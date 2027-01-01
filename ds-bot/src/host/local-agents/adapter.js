// The LlmAdapter that serves every local-agent route. A DS Bot Bot whose model
// is one of these routes answers through a local agent CLI instead of a model
// API: the loop, Sessions, tools and approvals are the ordinary ones; this
// adapter turns each request into a prompt for the CLI session the Session is
// mapped to, and the CLI's output back into stream chunks.
import { createHash } from 'node:crypto'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { contextExcerpt, textOf, visibleText } from '../text.js'
import { STEER_CUT } from '../constants.js'
import { isComputerTool } from '../computer/catalog.js'
import { engineOf, cliMode } from './engines.js'
import { streamGroupQueries } from './group-query.js'
import { LoopbackMcp } from './mcp.js'
import { blocksText, compactBlocks, hasLiveImage, hydrateImageBlock, materializeMessageBlocks } from './images.js'

export const DEFAULT_CONTEXT_WINDOW = 200_000
const FOLLOW_UP = 'Private follow-up. Answer the user now with send_message_to_user_async if available, then continue the original task unless the user changes or cancels it. Do not repeat that reply at the end.\n\n'
// The replay window when a CLI session is new or its resume failed.
const REPLAY_MESSAGES = 24
const REPLAY_CHARS = 24 * 1024
const IDLE_CLOSE_MS = 10 * 60_000
const APPROVE_TOOL = 'approve_agent_action'

// A title request never reaches the CLI.
function titleChunk(text) {
  const title = text.slice(0, 60)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: title },
    { type: 'block-end', index: 0, block: { type: 'text', text: title } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// A compaction request neither: a deterministic digest of the messages.
function digestChunks(messages) {
  const lines = []
  let used = 0
  for (const message of messages ?? []) {
    const text = textOf(message.content).replace(/\s+/g, ' ').trim()
    if (text === '') continue
    const line = `${message.role}: ${text.slice(0, 300)}`
    if (used + line.length > 8 * 1024) break
    lines.push(line)
    used += line.length
  }
  const text = `[Earlier conversation, condensed]\n${lines.join('\n')}`
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// Marks the one retry of a turn whose saved Claude conversation was gone.
const RESUME_RETRIED = Symbol('resume retried')

const abortedTurn = () => ({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } })

export class LocalAgentAdapter extends LlmAdapter {
  // deps: {rt, findExecutable, spawnEngine(kind,route,engine), record(sessionId),
  //        saveRecord, dropRecord, presetFor(sessionId), toolsFor(options), signInHint(route),
  //        usedModels(route)}
  constructor(deps) {
    super()
    this.deps = deps
    this.engines = new Map()   // route, or route and session for agy
    this.live = new Map()      // sessionId -> live session
    this.modelCache = new Map()
    this.probes = new Map()    // route -> the probe under way
    this.disposed = false
  }

  providerInfo(route) {
    const engine = engineOf(route, this.deps.customAgents())
    return { id: route, name: engine?.name ?? route }
  }
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }

  engine(route, key = route) {
    let driver = this.engines.get(key)
    if (driver === undefined) {
      const spec = engineOf(route, this.deps.customAgents())
      if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'NO_ADAPTER')
      driver = this.deps.spawnEngine(spec.kind, route, spec)
      this.engines.set(key, driver)
    }
    return driver
  }

  // What DS Bot knows of a route without starting its CLI: the CLI's default, what a
  // probe found, and what a Bot runs on. DSH and the catalog ask this for every route.
  async listModels(route) {
    if (engineOf(route, this.deps.customAgents()) === undefined) return []
    const listed = [{ provider: route, id: 'default', name: 'CLI default' }, ...(this.modelCache.get(route) ?? [])]
    const used = (this.deps.usedModels?.(route) ?? []).filter(id => !listed.some(model => model.id === id))
    // On restart a saved model is already in use before its menu has queried the
    // CLI. DSH validates the effort against this list even for restored Sessions.
    const saved = route === 'local-codex-cli' && !this.modelCache.has(route)
      ? this.deps.rt?.state?.localAgents?.codexReasoning : undefined
    return [...listed, ...used.map((id) => {
      const reasoning = saved?.find(entry => entry.id === id)?.reasoning
      return { provider: route, id, name: id, ...(reasoning ? { reasoning } : {}) }
    })]
  }

  // Asks one CLI what it serves, once. A failure is not kept, so the next look tries
  // again. The process it took leaves unless a Session runs on it.
  async probeModels(route) {
    if (this.modelCache.has(route)) return this.listModels(route)
    if (engineOf(route, this.deps.customAgents()) === undefined) return []
    let probe = this.probes.get(route)
    if (probe === undefined) {
      probe = this.askModels(route).finally(() => this.probes.delete(route))
      this.probes.set(route, probe)
    }
    await probe
    return this.listModels(route)
  }

  async askModels(route) {
    const engine = this.engine(route)
    try {
      const models = await engine.listModels({ cwd: this.deps.probeCwd(), mcp: undefined })
      this.modelCache.set(route, (models ?? []).filter(model => model.id !== 'default')
        .map(model => ({ provider: route, id: model.id, name: model.name ?? model.id, ...(model.reasoning ? { reasoning: model.reasoning } : {}) })))
      // Keep only capabilities from a successful probe. The menu must still
      // probe again after a restart, and a failed probe must not erase them.
      if (route === 'local-codex-cli' && this.deps.rt?.state?.localAgents) {
        const saved = this.deps.rt.state.localAgents
        const levels = this.modelCache.get(route).filter(entry => entry.reasoning?.efforts?.length)
          .map(({ id, reasoning }) => ({ id, reasoning }))
        if (JSON.stringify(saved.codexReasoning ?? []) !== JSON.stringify(levels)) {
          saved.codexReasoning = levels
          await this.deps.rt.save()
        }
      }
    } catch { /* the menu still has the CLI's default */ }
    if (![...this.live.values()].some(other => other.engine === engine && !other.dead)) await engine.close?.().catch(() => {})
  }

  dropModelCache(route) {
    if (route === undefined) this.modelCache.clear()
    else this.modelCache.delete(route)
  }

  async resolveModel(route, model) {
    const spec = engineOf(route, this.deps.customAgents())
    const listed = (await this.listModels(route).catch(() => [])).find(entry => entry.id === model)
    return {
      provider: route,
      id: model,
      name: listed?.name ?? model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: spec?.contextWindow ?? DEFAULT_CONTEXT_WINDOW },
      // The thinking levels the engine advertises for this model, if any.
      ...(listed?.reasoning ? { reasoning: listed.reasoning } : {}),
    }
  }

  // ---------------------------------------------------------------------------
  // The live bridge for one DS Bot Session.
  async liveFor(options) {
    const sessionId = String(options.sessionId)
    let live = this.live.get(sessionId)
    const route = options.provider
    const saved = this.deps.record(sessionId)
    let record = saved?.route === undefined || saved.route === route ? saved : undefined
    // Resume only in the folder and sandbox that own the conversation. A
    // loaded app-server thread can ignore replacement settings on resume.
    const codex = route === 'local-codex-cli'
    const cwd = codex && (!live || live.state === 'idle') ? await this.deps.cwdFor(sessionId) : undefined
    const preset = codex ? this.deps.presetFor(sessionId) : undefined
    const changed = value => (cwd !== undefined && value?.cwd !== undefined && value.cwd !== cwd)
      || (preset !== undefined && value?.preset !== undefined && value.preset !== preset)
    if (changed(record)) record = undefined
    // agy binds team tools to the process. Private and group chats need
    // independent workers even when both belong to the same Bot.
    const engineKey = route === 'local-agy-cli' ? JSON.stringify([route, sessionId]) : route
    if (live !== undefined && !live.dead && live.route === route) {
      // An agent CLI can exit between the spawn and its first message (a failed
      // sign-in, for one): the cached bridge is dead, so the next call starts a
      // new process instead of writing into the one that is gone.
      if (live.engineSession?.dead === true) {
        this.rollbackUnread(live, sessionId)
        live.engineSession = undefined
        live.pumpToken = {}
        // The queue belongs to the process that is gone: the retry starts clean
        // instead of reading its exit as the new turn's failure.
        live.events.length = 0
      }
      // A CLI takes its model when its session opens. Another model reopens the same
      // CLI session as soon as no turn runs in it.
      if (live.state !== 'idle' || (!changed(live) && live.model === options.model && live.engineKey === engineKey)) return live
      if (changed(live)) record = undefined
      await this.closeLive(live, { idle: true })
    } else if (live !== undefined) await this.closeLive(live)
    const spec = engineOf(route, this.deps.customAgents())
    if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'LOCAL_AGENT_MISSING')
    const engine = this.engine(route, engineKey)
    live = {
      sessionId, route, spec, engine, engineKey, dead: false,
      record,
      cliSessionId: record?.cliSessionId,
      handed: record?.handedId,
      promptHash: record?.promptHash,
      engineSession: undefined,
      mcp: undefined,
      events: [],
      waiters: [],
      pending: new Map(),   // dshCallId -> {name, mcpCallId?, reply?}
      started: false,
      steered: new Set(),
      // 'idle': no CLI turn. 'running': a prompt is in flight. 'suspended': the
      // turn waits on a bridged tool call or a permission answer.
      state: 'idle',
      // Prompts queued while a turn runs (ACP speaks one prompt at a time);
      // the drain sends the next one when the turn ends.
      queue: [],
      idle: undefined,
      cwd: cwd ?? record?.cwd,
      preset,
      model: options.model,
    }
    live.armIdle = () => {
      clearTimeout(live.idle)
      live.idle = setTimeout(() => {
        if (live.state === 'idle') void this.closeLive(live, { idle: true })
      }, IDLE_CLOSE_MS)
      live.idle.unref?.()
    }
    live.push = (event) => {
      live.armIdle()
      if (event.type === 'text' && !live.dead && live.state === 'suspended' && live.steered.size) {
        this.deps.rt?.showSteer?.(sessionId, event.text)
        // No adapter stream is open during execute(). Keep the receipt on
        // this exact event so its later history pass can bind the real slot.
        if (event.delivery === 'async' && event.text.trim() && live.spec.kind === 'codex' && live.pending.size) {
          const ahead = live.events.filter(e => e.type === 'text' && e.text.trim())
          const safe = ahead.length < 32 && ahead.every(e => e.posted)
            && !live.events.some(e => ['call', 'permission', 'done', 'error', 'steer'].includes(e.type))
          if (safe) event.posted = this.deps.rt?.publishCodexReply?.(sessionId, ahead.length, event.text, live.steered)
        }
      }
      const waiter = live.waiters.shift()
      if (waiter !== undefined) waiter(event)
      else live.events.push(event)
    }
    live.next = () => (live.events.length > 0 ? Promise.resolve(live.events.shift()) : new Promise(resolve => live.waiters.push(resolve)))
    this.live.set(sessionId, live)
    return live
  }

  async closeLive(live, { idle = false } = {}) {
    if (live.dead) return
    live.dead = true
    clearTimeout(live.idle)
    this.live.delete(live.sessionId)
    const parked = idle && live.mcp && live.engine.parkMcp?.(live.sessionId, live.mcp)
    live.engine.forget?.(live.sessionId)
    if (!parked) live.mcp?.close()
    if (idle) {
      // The CLI session survives on the agent side; the process leaves and the
      // next prompt resumes it.
      live.engineSession = undefined
      live.started = false
    }
    for (const waiter of live.waiters.splice(0)) waiter({ type: 'done', reason: 'stop' })
    const stillUsed = [...this.live.values()].some(other => other.engine === live.engine && !other.dead)
    if (!stillUsed) {
      if (live.engineKey !== live.route) this.engines.delete(live.engineKey)
      await live.engine.close?.().catch(() => {})
    }
  }

  // The turn under way ends: the CLI stops, and a call it waits on gets an answer.
  stopTurn(live, reason) {
    live.steered?.clear()
    live.steering = undefined
    if (live.spec?.kind === 'codex') {
      // An aborted drain can leave an unresolved next() or buffered output.
      // Neither belongs to the next prompt on this same CLI thread.
      live.events.length = 0
      live.waiters.length = 0
    }
    live.state = 'idle'
    live.armIdle?.()
    live.queue.length = 0
    if (live.engineSession !== undefined) live.engine.cancel?.(live.engineSession)
    live.mcp?.failAll(new Error(reason))
    for (const pending of live.pending.values()) pending.resolve({ text: reason, isError: true })
    live.pending.clear()
  }

  // The Session left this CLI: its part moved on. Its process leaves; the CLI session
  // and its record stay, so opening that part again resumes it.
  async closeSession(sessionId, reason = 'the conversation moved on') {
    const live = this.live.get(String(sessionId))
    if (live === undefined) return
    this.stopTurn(live, reason)
    await this.closeLive(live, { idle: true })
  }

  // A Claude CLI that died before `system/init` never read the prompt it was
  // handed: roll the marker back in the live state and in the saved record, so a
  // host that restarts before the next call still replays the input. ACP and
  // Codex create their session before the prompt, so theirs was read.
  // A resume that found its conversation gone also drops the id: the next start
  // opens a new conversation and replays the history, instead of failing every
  // turn on the same id.
  rollbackUnread(live, sessionId) {
    if (live.spec.kind !== 'claude') return
    const session = live.engineSession
    if (session?.dead !== true || session.cliSessionId !== undefined || session.rolledBack === true) return
    session.rolledBack = true
    if (session.resumeMissing === true) {
      live.cliSessionId = undefined
      live.handed = undefined
      live.resumeLost = true
    } else live.handed = live.handedBefore
    this.deps.saveRecord(sessionId, { route: live.route, cliSessionId: live.cliSessionId, cwd: live.cwd, handedId: live.handed, promptHash: live.promptHash, model: live.model })
  }

  // The loopback MCP server for one live session; tools/call lands in its event queue.
  // `tools` lists the current turn's tools; the server outlives the turn that
  // started it, so tools/list reads the latest one.
  async ensureMcp(live, tools) {
    live.tools = tools
    if (live.mcp?.server.listening) return live.mcp
    const list = () => live.tools()
    const onCall = ({ name, arguments: args, callId }) => {
      const dshCallId = `dsbot-${callId}`
      return new Promise((resolve) => {
        live.pending.set(dshCallId, { name, mcpCallId: callId, resolve })
        live.push({ type: 'call', name, args, dshCallId })
      })
    }
    const parked = await live.engine?.takeMcp?.(live.sessionId, live.cliSessionId)
    const mcp = parked ?? new LoopbackMcp(list, onCall)
    if (parked) mcp.attach(list, onCall)
    else await mcp.listen()
    if (live.dead) mcp.close()
    live.mcp = mcp
    return mcp
  }

  // ---------------------------------------------------------------------------
  async *stream(options) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (options.purpose === 'session-title') {
      const first = (options.messages ?? []).find(message => message.role === 'user')
      const title = (textOf(first?.content).split('\n').find(line => line.trim() !== '') ?? 'Chat').trim()
      yield* titleChunk(title === '' ? 'Chat' : title)
      return
    }
    if (options.purpose === 'compaction') {
      yield* digestChunks(options.messages)
      return
    }
    const sessionId = options.sessionId
    if (sessionId === undefined) throw new LlmError('a local agent request needs a session', 'INVALID_REQUEST')
    if (options.signal?.aborted) {
      yield abortedTurn()
      return
    }
    const groupJobs = this.deps.rt?.groupQueries?.take(sessionId)
    if (groupJobs !== undefined) {
      yield* streamGroupQueries(this.deps, options, groupJobs)
      return
    }
    const live = await this.liveFor(options)

    if (live.state === 'suspended') live.state = 'running'
    live.receivedAt = undefined

    // What the request carries past the last handed message. When the marker is
    // gone the CLI session is stale or new: it gets a replay instead of a delta.
    const messages = options.messages ?? []
    const at = live.handed === undefined ? -1 : messages.findIndex(message => message.id === live.handed)
    const fresh = live.handed === undefined || at === -1
    const delta = fresh ? [] : messages.slice(at + 1)

    // Results of the calls the last step emitted answer the suspended CLI calls.
    // A user message never resolves an approve_agent_action pending: only that
    // tool's own result may. Outside private Codex user text may answer an MCP call
    // whose DSH tool concluded the turn (a question-type card).
    for (const message of delta) {
      if (message.role !== 'tool') continue
      const pending = live.pending.get(message.toolCallId)
      if (pending === undefined) continue
      live.pending.delete(message.toolCallId)
      // A computer observation can include a screenshot. Forward only the
      // image blocks the guarded DSH tool actually returned, never local paths.
      const images = live.spec.kind === 'codex' && !message.isError && (isComputerTool(pending.name) || pending.name.startsWith('mcp__'))
        ? (await materializeMessageBlocks(message.content, this.deps.readImage, { signal: options.signal })).filter(block => block.type === 'image')
        : []
      pending.resolve({ text: textOf(message.content) || (message.isError ? 'the call failed' : ''), isError: message.isError === true, images })
    }
    // The loop's runtime-context, time-context and snapshot user messages are
    // passive context, not input: they fold into the next real prompt or steer,
    // never start a prompt on their own and never resolve a pending card call.
    const isContextOnly = message => message?.role === 'user'
      && (message.source?.kind === 'runtime-context'
        || message.source?.kind === 'time-context'
        || message.source?.kind === 'ds-bot-time-context'
        || message.source?.kind === 'system-reminder'
        || message.source?.form === 'snapshot')
    const contextText = delta
      .filter(isContextOnly)
      .map(message => textOf(message.content)).filter(text => visibleText(text) !== '').join('\n')
    const hasMessageInput = message => visibleText(textOf(message.content)) !== '' || hasLiveImage(message.content)
    const users = delta.filter(message => message.role === 'user' && !isContextOnly(message)
      && !live.steered.delete(message.id) && hasMessageInput(message))
    // A private Codex steer cannot be a tool answer. Preserve the legacy card protocol elsewhere.
    const privateCodex = live.spec.kind === 'codex' && this.deps.privateChat?.(sessionId)
    const openCall = [...live.pending.entries()].find(([, entry]) =>
      !privateCodex && entry.name !== APPROVE_TOOL)
    const remaining = []
    let answered = openCall === undefined
    for (const message of users) {
      if (!answered && openCall !== undefined) {
        const [id, pending] = openCall
        live.pending.delete(id)
        pending.resolve({ text: textOf(message.content) || '[Image attached]' })
        answered = true
      } else {
        remaining.push(message)
      }
    }

    const system = messages.filter(message => message.role === 'system').map(message => textOf(message.content)).join('\n').trim()
    const promptHash = system === '' ? undefined : createHash('sha256').update(system).digest('hex')
    const mcp = await this.ensureMcp(live, () => this.deps.toolsFor(options))
    const cwd = live.cwd ?? await this.deps.cwdFor(sessionId)
    live.cwd = cwd

    if (options.signal?.aborted || live.dead) {
      if (!live.dead) live.armIdle()
      yield abortedTurn()
      return
    }
    const preset = this.deps.presetFor(sessionId)
    const mode = cliMode(live.spec.kind, preset)
    const instructions = system === '' ? undefined : system

    let freshCli = live.cliSessionId === undefined
    let replay = fresh
    if (live.engineSession === undefined) {
      const openArgs = {
        cwd,
        mcp,
        resumeId: live.cliSessionId,
        mode,
        preset,
        privateChat: this.deps.privateChat?.(sessionId) === true,
        model: options.model,
        // Codex carries the team instructions as developer config on a new
        // thread; Claude gets them appended at spawn; ACP reads them in the
        // first prompt below.
        instructions: live.spec.kind === 'codex' ? instructions : undefined,
        system: live.spec.kind === 'claude' ? instructions : undefined,
      }
      try {
        live.engineSession = await live.engine.open(sessionId, openArgs)
      } catch (error) {
        await this.closeLive(live)
        throw toLlmError(error, live)
      }
      if (live.dead) {
        yield abortedTurn()
        return
      }
      // A resumed CLI reports its id only with `system/init`: keep the saved one
      // in the meantime, or a resume that fails would erase it.
      const reportedId = live.engineSession.acpSessionId ?? live.engineSession.threadId ?? live.engineSession.cliSessionId
      // A failed resume can open a new CLI conversation. The handed marker
      // belongs to the old one, even if a new process recycled its id.
      if (!freshCli && (live.engineSession.resumed === false || (reportedId !== undefined && reportedId !== live.cliSessionId))) {
        freshCli = true
        replay = true
        live.handed = undefined
        live.promptHash = undefined
      }
      if (reportedId !== undefined) live.cliSessionId = reportedId
      live.started = true
      // The session's events feed this Session's queue: a call from any engine
      // kind reaches drain() through live.next().
      const session = live.engineSession
      const token = live.pumpToken = {}
      void (async () => {
        while (live.pumpToken === token && !live.dead) {
          const event = await session.next()
          if (live.pumpToken === token && !live.dead) live.push(event)
        }
      })()
      if (live.spec.kind !== 'acp' && instructions !== undefined) live.promptHash = promptHash
      this.deps.saveRecord(sessionId, { route: live.route, cliSessionId: live.cliSessionId, cwd, ...(live.preset ? { preset: live.preset } : {}), handedId: live.handed, promptHash: live.promptHash ?? promptHash, model: options.model })
      // Claude reports its session id with `system/init`, after start() resolved:
      // the record above has no id yet, so persist it when it lands or the next
      // host has nothing to resume and the conversation starts over.
      const pendingId = session.whenSessionId?.()
      if (pendingId !== undefined) {
        void pendingId.then((id) => {
          if (id === undefined || live.dead) return
          live.cliSessionId = id
          this.deps.saveRecord(sessionId, { route: live.route, cliSessionId: id, cwd, handedId: live.handed, promptHash: live.promptHash ?? promptHash, model: options.model })
        })
      }
    }

    // A user steer supersedes the input being opened. Run the usual
    // cancellation path so the ACP queue settles and the next prompt
    // starts after the old input. Ordinary aborts leave it unread.
    const cut = options.signal?.reason?.reason === STEER_CUT && live.spec.kind === 'acp'
    if ((options.signal?.aborted && !cut) || live.dead) {
      if (!live.dead) live.armIdle()
      yield abortedTurn()
      return
    }
    const hasActionableReplay = !replay || messages.some(message => message.role !== 'system'
      && !isContextOnly(message)
      && (message.role !== 'user' || hasMessageInput(message)))
    const imageOpts = { signal: options.signal, ...(this.deps.maxImageBytes !== undefined ? { maxBytes: this.deps.maxImageBytes } : {}) }
    let promptBlocks = []
    if (replay) {
      if (hasActionableReplay) {
        const replayText = renderReplay(messages, system, messages[at])
        const replayImages = await collectReplayImages(messages, this.deps.readImage, imageOpts)
        promptBlocks = compactBlocks([
          ...(replayText !== '' ? [{ type: 'text', text: replayText }] : []),
          ...replayImages,
        ])
      }
    } else {
      const userBlocks = []
      for (const message of remaining) {
        userBlocks.push(...await materializeMessageBlocks(message.content, this.deps.readImage, imageOpts))
      }
      if (userBlocks.length > 0) {
        const parked = live.pendingContext ?? ''
        live.pendingContext = ''
        const prefix = [parked, contextText].filter(text => visibleText(text) !== '').join('\n\n')
        promptBlocks = compactBlocks([
          ...(prefix !== '' ? [{ type: 'text', text: prefix }] : []),
          ...userBlocks,
        ])
      } else if (contextText !== '') {
        // Park metadata-only context until the next real prompt instead of
        // starting or queueing a standalone metadata turn.
        const combined = [live.pendingContext ?? '', contextText].filter(Boolean).join('\n')
        live.pendingContext = combined.length > 8 * 1024 ? combined.slice(-8 * 1024) : combined
      }
    }
    let sentInstructions = live.spec.kind !== 'acp' && freshCli && instructions !== undefined
    // A new CLI session gets its instructions in the open args or the replay;
    // the "updated" line is only for a session that saw older ones.
    if (instructions !== undefined && !freshCli && live.promptHash !== promptHash) {
      const updated = `Updated team instructions (replace earlier ones):\n\n${instructions}`
      if (live.spec.kind === 'codex') {
        await live.engine.instruct?.(live.engineSession, updated)
        sentInstructions = true
      } else if (promptBlocks.length > 0 || live.spec.kind === 'acp' || live.spec.kind === 'claude') {
        promptBlocks = compactBlocks([{ type: 'text', text: updated }, ...promptBlocks])
        sentInstructions = true
      }
    }
    if (promptBlocks.length > 0) {
      const userPriority = this.deps.prioritizeUser?.(sessionId) && remaining.some(message => message.source?.kind === 'user')
      if (live.spec.kind === 'codex' && live.state !== 'idle' && this.deps.privateChat?.(sessionId)
        && remaining.some(message => message.source?.kind === 'user')) {
        promptBlocks.unshift({ type: 'text', text: FOLLOW_UP })
      }
      this.sendInput(live, promptBlocks, options.signal, options.reasoningEffort, userPriority,
        privateCodex ? remaining.map(m => m.source?.rpcId).filter(Boolean) : [])
      if (sentInstructions) live.promptHash = promptHash
      // ACP only counts instructions once they reach the agent with a prompt.
      if (live.spec.kind === 'acp' && (freshCli || sentInstructions)) live.promptHash = promptHash
    }
    if (live.spec.kind === 'acp' && freshCli && promptBlocks.length === 0 && instructions !== undefined && hasActionableReplay) {
      this.sendInput(live, `Follow these instructions from the user's team for everything you do here. They sit on top of your own; when they conflict, these win.\n\n${instructions}`, options.signal, options.reasoningEffort)
      live.promptHash = promptHash
    }

    // An unchanged history starts no CLI turn.
    // Nothing can wake drain until a real prompt is sent.
    if (live.state === 'idle' && live.events.length === 0) {
      live.armIdle()
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    // The last DSH message is handed now; a later call sends only what follows.
    // The marker before it is kept: a start that fails before the CLI reads
    // anything must not count that message as delivered.
    const last = messages.at(-1)
    if (last !== undefined) {
      live.handedBefore = live.handed
      live.handed = last.id
      this.deps.saveRecord(sessionId, { route: live.route, cliSessionId: live.cliSessionId, cwd, ...(live.preset ? { preset: live.preset } : {}), handedId: live.handed, promptHash: live.promptHash ?? promptHash, model: options.model })
    }

    try {
      yield* this.drain(live, options)
    } catch (error) {
      // The caller sees the failure now: a start that died before reading its
      // prompt must not count as delivered, in case the host restarts next.
      this.rollbackUnread(live, sessionId)
      // The saved conversation is gone: start over in a new one with the
      // history, once, so the user sees the answer instead of this failure.
      if (live.resumeLost === true && options[RESUME_RETRIED] !== true) {
        live.resumeLost = false
        yield* this.stream({ ...options, [RESUME_RETRIED]: true })
        return
      }
      throw error
    }
  }

  wakeCodexStep(id) {
    const live = this.live.get(id)
    if (live?.spec.kind !== 'codex' || live.dead) return false
    if (live.state === 'suspended') this.steerDuringCall(live)
    else live.wakeSteer?.()
    return true
  }

  // During execute the loop cannot request another stream until the tool
  // returns. Send plain text now, leaving the inbox and call/result pairing
  // to DSH. Suppress only the corresponding ids on their normal history pass.
  steerDuringCall(live) {
    const { rt } = this.deps
    if (!this.deps.privateChat?.(live.sessionId) || !live.pending.size) return
    const blocks = []
    const ids = []
    const rpcIds = []
    for (const message of rt.privateSteers?.(live.sessionId) ?? []) {
      if (live.steered.has(message.id)) continue
      if (!message.id || !message.content?.every(block => block.type === 'text')) break
      const text = textOf(message.content)
      if (!visibleText(text)) break
      ids.push(message.id)
      if (message.source?.rpcId) rpcIds.push(message.source.rpcId)
      blocks.push({ type: 'text', text: rt.redactSecrets?.(text) ?? text })
    }
    if (!ids.length) return
    for (const id of ids) live.steered.add(id)
    this.steerCodex(live, [{ type: 'text', text: FOLLOW_UP }, ...blocks], undefined, undefined, rpcIds)
  }

  endCodexStep(id) {
    const live = this.live.get(id)
    if (live?.spec.kind === 'codex' && !live.dead && live.state !== 'idle') this.stopTurn(live, 'the turn was stopped')
  }

  // Keep input ordered even when turn/completed beats the steer response.
  // A rejected steer belongs to the next prompt; it cannot fail the active job.
  steerCodex(live, blocks, signal, effort, rpcIds = []) {
    const session = live.engineSession
    const generation = live.pumpToken
    const active = () => live.pumpToken === generation && !live.dead && !signal?.aborted && live.engineSession === session && live.state !== 'idle'
    const steer = async () => {
      if (!active()) return
      if (live.queue.length === 0) {
        try {
          await live.engine.steer(session, blocks, { signal })
        } catch (error) {
          if (!active()) return
          if (error?.deliveryUnknown) {
            live.push({ type: 'activity', own: true, text: '▸ Codex input delivery is uncertain. No automatic retry.' })
            for (const rpcId of rpcIds) this.deps.rt?.codexSteerResult?.(live.sessionId, rpcId, false)
            return
          }
          live.push({ type: 'activity', own: true, text: '▸ Codex could not steer this turn. Follow-up queued.' })
          live.queue.push({ blocks, effort })
          for (const rpcId of rpcIds) this.deps.rt?.codexSteerResult?.(live.sessionId, rpcId, 'queued')
          return
        }
        if (active() && live.steered.size && live.state === 'suspended') live.receivedAt = Date.now()
        if (active()) for (const rpcId of rpcIds) this.deps.rt?.codexSteerResult?.(live.sessionId, rpcId, true)
        return
      }
      live.queue.push({ blocks, effort })
      for (const rpcId of rpcIds) this.deps.rt?.codexSteerResult?.(live.sessionId, rpcId, 'queued')
    }
    live.steering = (live.steering ?? Promise.resolve()).then(steer)
  }

  // Input for the CLI: a fresh prompt while it is idle; while a turn runs or
  // waits on a bridged call, steering for Codex and Claude, or a queued prompt
  // for ACP (it speaks one prompt at a time; the drain sends it when the turn
  // ends, inside the same stream). The prompt request itself stays open for
  // the whole turn (ACP session/prompt ends when the agent's turn does), so it
  // is sent but not awaited; a send failure lands in the queue as an error.
  sendInput(live, input, signal, effort, userPriority = false, rpcIds) {
    const blocks = Array.isArray(input) ? input : [{ type: 'text', text: String(input ?? '') }]
    const text = typeof input === 'string' ? input : blocksText(blocks)
    if (live.state !== 'idle') {
      if (live.spec.kind === 'codex') {
        this.steerCodex(live, blocks, signal, effort, rpcIds)
        return
      }
      if (live.spec.kind === 'acp') {
        const queued = { text, blocks, effort, userPriority }
        const background = userPriority ? live.queue.findIndex(entry => !entry.userPriority) : -1
        if (background < 0) live.queue.push(queued)
        else live.queue.splice(background, 0, queued)
        return
      }
      try {
        Promise.resolve(live.engine.steer?.(live.engineSession, blocks))
          .catch(error => live.push({ type: 'error', error }))
      } catch (error) {
        live.push({ type: 'error', error })
      }
      return
    }
    live.state = 'running'
    try {
      Promise.resolve(live.engine.prompt(live.engineSession, blocks, { signal, effort }))
        .catch(error => live.push({ type: 'error', error }))
    } catch (error) {
      live.push({ type: 'error', error })
    }
  }

  // Consume the CLI's events until the turn ends or a bridged call suspends it.
  async *drain(live, options) {
    if (live.spec?.kind === 'codex' && this.deps.privateChat?.(live.sessionId)) {
      let waking = false
      live.wakeSteer = () => {
        if (waking || !this.deps.rt?.hasPrivateSteer?.(live.sessionId)) return
        waking = true
        live.push({ type: 'steer', reset: () => { waking = false } })
      }
      live.wakeSteer()
    }
    let index = 0
    let textBuf = ''
    let textIndex = -1
    let answerIndex = 0
    let thinkBuf = ''
    let thinkIndex = -1
    // Open text and reasoning stay open in parallel; each closes when it has to.
    const closeBlocks = function* () {
      if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
      if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
    }
    const emitCalls = (calls) => {
      const chunks = []
      calls.forEach((call, offset) => {
        const at = index + offset
        chunks.push(
          { type: 'block-start', index: at, blockType: 'tool-call' },
          { type: 'tool-call-delta', index: at, id: call.dshCallId, name: call.name, argumentsDelta: JSON.stringify(call.args ?? {}) },
          { type: 'block-end', index: at, block: { type: 'tool-call', id: call.dshCallId, name: call.name, arguments: JSON.stringify(call.args ?? {}) } },
        )
      })
      index += calls.length
      return chunks
    }
    // One abort promise for the whole drain: the earlier version added a
    // listener per event and never removed it.
    let abortReject
    const abortPromise = new Promise((_, reject) => { abortReject = reject })
    const onAbort = () => abortReject(options.signal?.reason ?? new Error('aborted'))
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort)
    try {
    for (;;) {
      const event = await Promise.race([live.next(), abortPromise]).catch(error => ({ type: 'abort', error }))
      if (event.type === 'abort') {
        this.stopTurn(live, 'the turn was stopped')
        yield abortedTurn()
        return
      }
      switch (event.type) {
        case 'steer':
          event.reset()
          if (!this.deps.rt?.hasPrivateSteer?.(live.sessionId)) break
          // Yield just the adapter step. DSH now commits the pending messages
          // in order, with their original ids and attachment/approval handling.
          yield* closeBlocks()
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        case 'text': {
          // Codex emits complete messages, including separate async replies.
          if (live.spec?.kind === 'codex' && textIndex !== -1) yield* closeBlocks()
          if (this.deps.rt?.groupOwners?.has(live.sessionId)) this.deps.rt.touchRoomTurn?.(live.sessionId)
          if (textIndex === -1) {
            if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
            yield { type: 'block-start', index: index++, blockType: 'text' }
            textIndex = index - 1
          }
          textBuf += event.text
          yield { type: 'text-delta', index: textIndex, text: event.text }
          if (live.spec?.kind === 'codex' && event.text.trim()) {
            if (event.delivery === 'async' && !live.dead && !options.signal?.aborted) {
              if (event.posted) this.deps.rt?.bindCodexReply?.(live.sessionId, answerIndex, event.text, event.posted)
              else this.deps.rt?.publishCodexReply?.(live.sessionId, answerIndex, event.text)
            }
            answerIndex++
          }
          break
        }
        case 'thought':
        case 'activity': {
          if (this.deps.rt?.groupOwners?.has(live.sessionId)) {
            this.deps.rt.touchRoomTurn?.(live.sessionId)
            if (event.type === 'activity' && event.own !== true) this.deps.rt.workRoomTurn?.(live.sessionId, 'local_tool')
          }
          // An activity line stands on its own line of the reasoning, which is
          // how the chat tells it from the thought around it.
          const text = event.type === 'activity' ? `${thinkBuf === '' || thinkBuf.endsWith('\n') ? '' : '\n'}${event.text}\n` : event.text
          if (thinkIndex === -1) {
            if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
            yield { type: 'block-start', index: index++, blockType: 'reasoning' }
            thinkIndex = index - 1
          }
          thinkBuf += text
          yield { type: 'reasoning-delta', index: thinkIndex, text }
          break
        }
        case 'heartbeat': {
          if (this.deps.rt?.groupOwners?.has(live.sessionId)) this.deps.rt.touchRoomTurn?.(live.sessionId)
          break
        }
        case 'usage': yield { type: 'usage', usage: event.usage }; break
        case 'call': {
          yield* closeBlocks()
          live.state = 'suspended'
          if (live.spec.kind === 'codex') this.steerDuringCall(live)
          // A team tool the CLI invoked over the loopback MCP server.
          for (const chunk of emitCalls([{ name: event.name, args: event.args, dshCallId: event.dshCallId }])) yield chunk
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'permission': {
          // The preset answers what it already decides, also on an agent with no
          // matching mode of its own: full access allows, read-only refuses a change.
          const answer = event.explicit ? undefined : presetAnswer(this.deps.presetFor(live.sessionId), event)
          if (answer !== undefined) { event.reply(answer); break }
          yield* closeBlocks()
          live.state = 'suspended'
          // The CLI's own permission prompt, bridged as an approval tool call.
          const call = { name: APPROVE_TOOL, args: { action: event.action, ...(event.detail ? { detail: event.detail } : {}) }, dshCallId: event.id }
          live.pending.set(event.id, { name: APPROVE_TOOL, resolve: (result) => event.reply(pickAllowOption(event.options, result)) })
          if (live.spec.kind === 'codex') this.steerDuringCall(live)
          for (const chunk of emitCalls([call])) yield chunk
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'done': {
          if (live.steering) {
            await live.steering
            live.steering = undefined
            if (options.signal?.aborted || live.dead) {
              if (!live.dead) this.stopTurn(live, 'the turn was stopped')
              yield abortedTurn()
              return
            }
          }
          yield* closeBlocks()
          if (event.usage !== undefined) yield { type: 'usage', usage: event.usage }
          live.state = 'idle'
          live.armIdle?.()
          // Input queued while this turn ran goes out as the next prompt
          // inside the same drain (ACP takes one prompt at a time).
          if (!live.dead && live.engineSession !== undefined) {
            const next = live.queue.shift()
            if (next !== undefined) {
              this.sendInput(live, next.blocks ?? next.text, options.signal, next.effort)
              break
            }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        case 'error': {
          live.state = 'idle'
          live.armIdle?.()
          throw toLlmError(event.error, live)
        }
        default: break
      }
    }
    } finally {
      live.wakeSteer = undefined
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  async dispose() {
    this.disposed = true
    for (const live of Array.from(this.live.values())) await this.closeLive(live)
    for (const engine of Array.from(this.engines.values())) await engine.close?.().catch(() => {})
    this.engines.clear()
  }
}

// The result DSH gives approve_agent_action decides the agent's option: only
// the structured {"decision":"allow"} the tool returns on approval counts;
// free text, a parse failure, an error or a denial rejects the action.
function pickAllowOption(options, result) {
  if (result.isError === true) return null
  let decision
  try { decision = JSON.parse(result.text ?? '')?.decision } catch { decision = undefined }
  if (decision !== 'allow') return null
  return optionOf(options, 'allow') ?? null
}

// The agent's one-time option of a kind ('allow' or 'reject'), else any of it.
// A one-time allow leaves the agent's own saved rules as they were.
const optionOf = (options, kind) => ((options ?? []).find(entry => entry.kind === `${kind}_once`)
  ?? (options ?? []).find(entry => (entry.kind ?? '').startsWith(kind)))?.optionId

// What the preset answers without asking: an option id, null to refuse, or
// undefined to ask the user.
function presetAnswer(preset, event) {
  if (preset === 'danger-full-access') return optionOf(event.options, 'allow')
  if (preset === 'read-only' && event.changes === true) return optionOf(event.options, 'reject') ?? null
  return undefined
}

// Collect live image blocks from the current turn (all user/tool messages after
// the last assistant message) so a fresh or replayed CLI session still receives
// images attached on turn 1 even when runtime/time context messages follow them.
async function collectReplayImages(messages, readImage, options) {
  const body = (messages ?? []).filter(message => message.role !== 'system')
  let from = 0
  for (let at = body.length - 1; at >= 0; at -= 1) {
    if (body[at].role === 'assistant') { from = at + 1; break }
  }
  const images = []
  for (const message of body.slice(from)) {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'image' && block.offloaded !== true) {
        images.push(await hydrateImageBlock(block, readImage, options))
      }
    }
  }
  return images
}

function replayMessageText(content) {
  const text = textOf(content)
  const imageNotes = (Array.isArray(content) ? content : [])
    .filter(block => block?.type === 'image')
    .map(block => (block.name ?? block.attachment?.name ? `[Image: ${block.name ?? block.attachment.name}]` : '[Image]'))
  return [text, ...imageNotes].filter(Boolean).join('\n')
}

// A tool-heavy turn can push the goal and later corrections out of a plain
// tail window. Reserve their places first, then emit in chronological order.
function renderReplay(messages, system, handed) {
  const body = (messages ?? []).filter(message => message.role !== 'system')
  if (!body.length) return ''
  const latest = body.length - 1
  const handoff = body.findLastIndex(message => message.source?.handoff === true)
  const users = body.flatMap((message, i) => i > handoff && message.role === 'user' && message.source?.kind === 'user' ? [i] : [])
  const picked = new Map()
  let used = 0
  let clipped = false
  const take = (i, whole = false) => {
    if (i === undefined || picked.has(i)) return
    if (!whole && (picked.size >= REPLAY_MESSAGES || used >= REPLAY_CHARS)) return
    const message = body[i]
    const text = replayMessageText(message.content)
    const label = message.role === 'assistant' ? 'You' : message.role === 'tool' ? `Tool result (${message.toolCallId ?? 'call'})` : 'User'
    const shortened = whole ? text : contextExcerpt(text, 2_000)
    const line = label + ': ' + shortened
    if (!whole && used + line.length + 2 > REPLAY_CHARS) return
    if (shortened !== text) clipped = true
    picked.set(i, line)
    used += line.length + 2
  }
  take(latest, true)
  for (const [i, message] of body.entries()) if (message.source?.handoff === true) take(i, true)
  // The clock or a skills snapshot can come after a due task. Reserve unread
  // reminders verbatim: clipping the JSON can also remove its safety limits.
  // Leave handled reminders in ordinary, bounded history.
  const boundary = body.findLastIndex(message => message === handed || message.role === 'assistant' || message.role === 'tool')
  for (let i = Math.max(handoff, boundary) + 1; i <= latest; i++) {
    if (body[i].role === 'user' && body[i].source?.kind === 'schedule') take(i, true)
  }
  // The final human message may be followed by passive runtime context.
  take(users.at(-1), true)
  take(users[0])
  for (const i of users.slice(-4).reverse()) take(i)
  for (let i = latest; i >= 0 && picked.size < REPLAY_MESSAGES && used < REPLAY_CHARS; i--) take(i)
  const head = system === '' ? '' : `The team instructions for this conversation:\n${system}\n\n`
  const note = clipped || picked.size < body.length
    ? 'Some older context was omitted or shortened ([…]). Use earlier messages only for context. Respect later corrections, do not repeat completed actions, and ask if a missing constraint matters.\n\n' : ''
  const lines = [...picked.keys()].sort((a, b) => a - b).map(i => picked.get(i))
  return `${head}${note}The conversation so far (oldest first):\n\n${lines.join('\n\n')}`
}

// Process exits, missing CLIs, quota and sign-in failures get typed codes so DS
// Bot's repair card can act on them.
function toLlmError(error, live) {
  if (error instanceof LlmError) return error
  const text = String(error?.message ?? error)
  const code = error?.code === 'NO_ADAPTER' ? 'LOCAL_AGENT_MISSING'
    : /not signed in|not logged in|login required|unauthorized|authentication/i.test(text) ? 'LOCAL_AGENT_SIGNIN'
      : /quota|rate.?limit|usage limit|exceeded/i.test(text) ? 'LOCAL_AGENT_QUOTA'
        : /exited|spawn|ENOENT/i.test(text) ? 'LOCAL_AGENT_EXIT'
          : error?.code ?? 'LOCAL_AGENT_ERROR'
  const hint = code === 'LOCAL_AGENT_SIGNIN' ? ` Sign in with: ${live?.spec?.signIn ?? `${live?.spec?.command ?? 'the CLI'} login`}.` : ''
  return new LlmError(`${text}${hint}`, code, error?.status === undefined ? {} : { status: error.status })
}
