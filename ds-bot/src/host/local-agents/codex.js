// The Codex app-server engine: `codex app-server --listen stdio://`, one
// JSON-RPC process per route that multiplexes threads. DS Bot Sessions map to
// threads; turns stream item notifications back.
import { randomUUID } from 'node:crypto'
import { JsonRpcPeer, wireProcess, EventQueue } from './jsonrpc.js'
import { cleanEnv, spawnAgent } from './discover.js'
import { toCodexInput } from './images.js'

const RECENT_COMPLETIONS = 512
const TOOL_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageGeneration'])

// Injecting even a history-only user item during a final response can
// schedule another model request. Carry acknowledged checks on a real input.
function userInput(thread, blocks) {
  const input = toCodexInput(blocks)
  const checks = thread.answeredChecks
  thread.answeredChecks = undefined
  if (input.length && thread.privateChat && checks && checks.id === thread.threadId) {
    const quoted = checks.questions.map(q => '“' + q + '”').join(', ')
    input.unshift({ type: 'text', text: 'Earlier status checks already answered by the host: ' + quoted + '. Do not repeat the status. The new input follows.\n\n' })
  }
  return input
}

// The name the loopback MCP server is registered under in each thread's config.
const MCP_SERVER = 'dsbot'
const mcpConfig = mcp => ({ url: mcp.url, http_headers: { Authorization: `Bearer ${mcp.token}` } })

export class CodexEngine {
  constructor(route, engine, { findExecutable }) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.child = undefined
    this.peer = undefined
    this.threads = new Map()
    this.idleMcp = new Map()
    // A resumed thread gets a new event queue. Keep only recent identities,
    // never message bodies, across that handoff.
    this.completed = new Set()
  }

  threadFor(dshSessionId) {
    let thread = this.threads.get(dshSessionId)
    // A thread whose process exited keeps its queue and, with it, the pump
    // still waiting there: a resumed thread needs a fresh one.
    if (thread === undefined || thread.dead) {
      const queue = new EventQueue()
      thread = { dshSessionId, threadId: undefined, dead: false, push: event => queue.push(event), next: () => queue.next() }
      this.threads.set(dshSessionId, thread)
    }
    return thread
  }

  ensure() {
    if (this.starting !== undefined) return this.starting
    if (this.peer !== undefined) return Promise.resolve(this.peer)
    // Other sessions must wait for initialize, including its capabilities.
    const starting = this.initialize().catch(error => {
      if (this.starting === starting) void this.close()
      throw error
    }).finally(() => {
      if (this.starting === starting) this.starting = undefined
    })
    this.starting = starting
    return starting
  }

  async initialize() {
    const bin = this.findExecutable(this.engine.command)
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    const env = cleanEnv(this.engine.env ?? {})
    // Only Codex's local MCP traffic should bypass inherited HTTP proxies.
    const bypass = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost', '::1'].join(',').split(',').map(host => host.trim()).filter(Boolean)
    env.NO_PROXY = env.no_proxy = [...new Set(bypass)].join(',')
    const child = spawnAgent(bin, this.engine.args ?? [], {
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    })
    this.child = child
    const peer = this.peer = new JsonRpcPeer(line => child.stdin.write(`${JSON.stringify(line)}\n`))
    wireProcess(child, peer)
    child.on('error', error => peer.close(error))
    child.on('exit', () => {
      peer.close(new Error(`${this.engine.name} exited`))
      // A process close() let go of must not take the one that replaced it along.
      if (this.child !== child) return
      this.closeMcp()
      this.child = undefined
      this.peer = undefined
      for (const thread of this.threads.values()) {
        thread.dead = true
        thread.push({ type: 'error', error: new Error(`${this.engine.name} exited`) })
      }
    })
    peer.notificationHandler = (method, params) => {
      if (this.child === child) this.onNotice(method, params)
    }
    peer.requestHandler = (method, params) => this.onRequest(method, params)
    await peer.request('initialize', {
      clientInfo: { name: 'ds-bot', title: null, version: '1' },
      ...(this.engine.groupQuery ? { capabilities: { experimentalApi: true } } : {}),
    }, { timeout: 30_000 })
    peer.notify('initialized', {})
    return peer
  }

  firstCompletion(thread, turnId, item) {
    if (!turnId) return true
    const turn = JSON.stringify([thread.dshSessionId, thread.threadId, turnId])
    if (this.completed.has(turn)) return false
    // An unidentifiable item might be an intentional repeat. A progress
    // update must not reserve the answer's id.
    if (item && (typeof item.id !== 'string' || !item.id)) return true
    const key = item ? turn + (item.phase === 'commentary' ? ':progress:' : ':answer:') + item.id : turn
    if (item && this.completed.has(key)) return false
    this.completed.add(key)
    if (this.completed.size > RECENT_COMPLETIONS) this.completed.delete(this.completed.values().next().value)
    return true
  }

  onNotice(method, params) {
    if (!params?.threadId) return
    const thread = [...this.threads.values()].find(entry => !entry.dead && entry.threadId === params.threadId)
    // The start reply and the first items may share a stdout read. Wait for
    // the reply's turn id before accepting either a late replay or this turn.
    if (thread?.earlyNotices && (method === 'item/started' || method === 'item/completed' || method === 'turn/completed')) {
      thread.earlyNotices.push([method, params])
      return
    }
    switch (method) {
      case 'thread/closed':
        for (const [sessionId, parked] of this.idleMcp) {
          if (parked.threadId === params?.threadId) this.dropMcp(sessionId, parked)
        }
        break
      case 'item/started':
      case 'item/completed': {
        const item = params?.item ?? {}
        if (thread === undefined || thread.awaitingPrompt) break
        if (params.turnId && thread.turnId && params.turnId !== thread.turnId) break
        // Native tools do not appear in DSH's tool/call list. Keep only
        // timestamps for the running turn, never arguments, text or output.
        if (thread.privateChat && thread.turnId && params.turnId === thread.turnId && item.id && TOOL_ITEMS.has(item.type)) {
          if (method === 'item/started') {
            thread.toolStarts ??= new Map()
            if (!thread.toolStarts.has(item.id)) thread.toolStarts.set(item.id, Date.now())
          } else if (thread.toolStarts?.delete(item.id)) thread.lastToolAt = Date.now()
        }
        if (item.type === 'agentMessage' || item.type === 'agent_message') {
          // A start snapshot can already contain the entire async message.
          // Only the completed item owns the text, including any streamed deltas.
          if (method !== 'item/completed' || typeof item.text !== 'string' || !item.text) break
          if (!this.firstCompletion(thread, params.turnId ?? thread.turnId, item)) break
          if (item.phase === 'commentary') {
            if (!this.engine.groupQuery) thread.push({ type: 'activity', own: true, text: '▸ ' + item.text.replaceAll('\n', '\n▸ ') })
          } else {
            const early = item.delivery === 'async' && item.phase === 'final_answer' && thread.privateChat
              && thread.turnId && params.turnId === thread.turnId && typeof item.id === 'string' && item.id
            thread.push({ type: 'text', text: item.text, ...(early ? { delivery: 'async' } : {}) })
          }
        } else if (item.type === 'reasoning') thread.push({ type: 'thought', text: (item.content ?? []).join('') || item.text || '' })
        else if (method === 'item/started' && item.type !== undefined) thread.push({ type: 'activity', text: `▸ ${activityOf(item)}`, own: item.type === 'mcpToolCall' && item.server === 'dsbot' })
        else if (method === 'item/completed' && item.type !== undefined) thread.push({ type: 'heartbeat' })
        break
      }
      case 'turn/completed': {
        if (thread === undefined || thread.awaitingPrompt) break
        const turn = params?.turn ?? {}
        // A delayed interrupt acknowledgement can follow the next turn/start.
        // A terminal without its own id only closes the current prompt. It
        // must not reserve a reused start id for a future prompt.
        const id = turn.id ?? params.turnId
        if (id !== undefined && thread.turnId !== undefined && id !== thread.turnId) break
        if (!this.firstCompletion(thread, id)) break
        thread.turnId = undefined
        thread.toolStarts = thread.lastToolAt = undefined
        if (turn.status !== 'completed') thread.answeredChecks = undefined
        thread.awaitingPrompt = true
        if (turn.status === 'failed') thread.push({ type: 'error', error: new Error(turn.error?.message ?? 'the turn failed') })
        else thread.push({ type: 'done', reason: 'stop' })
        break
      }
      case 'thread/tokenUsage/updated': {
        if (thread === undefined) break
        const usage = params?.tokenUsage ?? params?.usage
        if (usage !== undefined) thread.push({ type: 'usage', usage: { inputTokens: usage.inputTokens ?? usage.input_tokens ?? 0, outputTokens: usage.outputTokens ?? usage.output_tokens ?? 0 } })
        break
      }
      default: break
    }
  }

  // Server-initiated approval requests bridge to the approval tool.
  onRequest(method, params) {
    if (this.engine.groupQuery) {
      if (method === 'item/tool/call' && this.queryCall) return this.queryCall(params)
      return Promise.reject({ code: -32601, message: 'Not available to group queries' })
    }
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'execCommandApproval' || method === 'patchApproval') {
      const thread = [...this.threads.values()].find(entry => entry.threadId === params?.threadId)
      const options = (params?.availableDecisions ?? params?.decisions ?? ['accept', 'decline']).map(decision => ({ optionId: decision, kind: decision === 'accept' || decision === 'acceptForSession' ? 'allow_once' : 'reject_once', name: decision }))
      return new Promise((resolve) => {
        const reply = (decision) => resolve({ decision: decision ?? 'decline' })
        thread?.push({
          type: 'permission', id: `perm-${Math.random().toString(36).slice(2)}`, reply,
          action: params?.reason ?? params?.command ?? 'The agent asks to run an action',
          changes: true,
          detail: detailText(params),
          options,
        })
      })
    }
    // Codex asks before every MCP tool call under `on-request`. A refusal reads as
    // "user rejected MCP tool call", so DS Bot's own loopback server is approved
    // here: each tools/call is separately authorized and executed by DSH.
    // A CLI-native server can only receive an explicit one-time approval.
    if (method === 'mcpServer/elicitation/request' && params?._meta?.codex_approval_kind === 'mcp_tool_call') {
      const thread = [...this.threads.values()].find(entry => !entry.dead && entry.threadId === params.threadId)
      const decision = action => ({ action, content: null, _meta: null })
      if (thread?.mcp && params.serverName === MCP_SERVER) return Promise.resolve(decision('accept'))
      const tool = params._meta.tool_name
      if (thread?.privateChat && thread.mode !== 'read-only' && thread.turnId && thread.turnId === params.turnId
        && params.mode === 'form' && Object.keys(params.requestedSchema?.properties ?? {}).length === 0
        && /^[a-z0-9_.-]+$/i.test(params.serverName ?? '') && /^[a-z0-9_.-]+$/i.test(tool ?? '')) {
        return new Promise(resolve => thread.push({
          type: 'permission', explicit: true, id: 'perm-' + randomUUID(),
          action: 'Allow this MCP call once: ' + params.serverName + ' / ' + tool + '?',
          options: [{ optionId: 'accept', kind: 'allow_once' }],
          reply: value => resolve(decision(value === 'accept' ? 'accept' : 'decline')),
        }))
      }
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  async open(dshSessionId, { cwd, mcp, resumeId, mode, instructions, model, privateChat }) {
    const peer = await this.ensure()
    const thread = this.threadFor(dshSessionId)
    // A cold thread/resume can play history before we have sent any input.
    thread.awaitingPrompt = true
    thread.mcp = mcp
    thread.mode = mode
    thread.privateChat = privateChat
    if (resumeId !== undefined) {
      // A duplicate saved id must never route this Bot to another Bot's tools.
      const taken = [...this.threads.values()].some(other => other !== thread && !other.dead && other.threadId === resumeId)
        || [...this.idleMcp.values()].some(parked => parked.threadId === resumeId)
      thread.threadId = taken ? undefined : resumeId
    }
    // Codex 0.166 reads `ThreadStartParams` from the top level and takes the MCP
    // servers from `config`; it drops unknown keys without a word. So the fields keep
    // their documented names: `sandbox`, `approvalPolicy`, and `config.mcp_servers`.
    // The team instructions belong to a new thread: a resumed one keeps the
    // instructions it was started with, and instruct() updates them later.
    const params = {
      cwd,
      ...(model && model !== 'default' ? { model } : {}),
      ...(mode ? { sandbox: mode, approvalPolicy: mode === 'danger-full-access' ? 'never' : 'on-request' } : {}),
      ...(mcp !== undefined ? { config: {
        mcp_servers: { [MCP_SERVER]: mcpConfig(mcp) },
        // Only this private thread needs an answer before the turn ends.
        ...(privateChat ? { 'features.send_message_to_user_async': true, 'features.defer_async_user_messaging': false } : {}),
      } } : {}),
    }
    thread.resumed = false
    if (thread.threadId !== undefined) {
      try {
        // thread/resume takes the same params, plus the thread id. The instructions it
        // was started with stay: they are not sent again here.
        const reply = await peer.request('thread/resume', { threadId: thread.threadId, ...params }, { timeout: 30_000 })
        if (reply?.thread?.id !== undefined && reply.thread.id !== thread.threadId) throw new Error('Unexpected thread id')
        thread.resumed = true
        return thread
      } catch (error) {
        if (thread.dead) throw error
        thread.threadId = undefined
        // A new thread must not inherit a loaded thread's endpoint or bearer.
        if (mcp !== undefined) {
          mcp.close()
          await mcp.listen()
          params.config.mcp_servers[MCP_SERVER] = mcpConfig(mcp)
        }
      }
    }
    const reply = await peer.request('thread/start', { ...params, ...(instructions ? { developerInstructions: instructions } : {}) }, { timeout: 60_000 })
    thread.threadId = reply?.thread?.id ?? reply?.threadId
    // Only a fresh server-side thread can recycle its entire id space.
    const prefix = JSON.stringify([dshSessionId, thread.threadId]).slice(0, -1) + ','
    for (const key of this.completed) if (key.startsWith(prefix)) this.completed.delete(key)
    return thread
  }

  // Follow-up instructions while a thread lives (Codex injects a developer item).
  async instruct(thread, text) {
    if (text === '') return
    await this.peer?.request('thread/inject_items', { threadId: thread.threadId, items: [{ type: 'developerMessage', text }] }, { timeout: 15_000 }).catch(() => {})
  }

  prompt(thread, blocks, options) {
    const start = this.startTurn(thread, blocks, options).finally(() => {
      if (thread.starting === start) thread.starting = undefined
    })
    thread.starting = start
    return start
  }

  async startTurn(thread, blocks, { signal, effort }) {
    const peer = await this.ensure()
    if (thread.interrupting) await thread.interrupting
    signal?.throwIfAborted()
    if (thread.dead || this.threads.get(thread.dshSessionId) !== thread) throw new Error('The Codex thread closed.')
    const early = []
    thread.toolStarts = thread.lastToolAt = undefined
    thread.earlyNotices = early
    try {
      const reply = await peer.request('turn/start', {
        threadId: thread.threadId,
        input: userInput(thread, blocks),
        // The app-server takes the level per turn and keeps it for the next ones.
        ...(effort === undefined ? {} : { effort }),
      // Keep the start acknowledgement available for a concurrent Stop.
      // Interrupt requires the actual turn id, never the last known one.
      }, { timeout: 30_000 })
      thread.turnId = reply?.turn?.id ?? reply?.id
      thread.awaitingPrompt = false
    } finally {
      thread.earlyNotices = undefined
    }
    if (this.threads.get(thread.dshSessionId) === thread) {
      for (const [method, params] of early) this.onNotice(method, params)
    }
    return thread.turnId
  }

  progress(thread) {
    const turn = thread?.turnId
    const current = () => turn && thread.threadId && thread.privateChat && !thread.dead && thread.turnId === turn
      && this.threads.get(thread.dshSessionId) === thread
    if (!current()) return
    return {
      toolSince: [...(thread.toolStarts?.values() ?? [])].at(-1),
      lastToolAt: thread.lastToolAt,
      remember: question => {
        if (!current()) return
        const id = thread.threadId
        if (thread.answeredChecks?.id !== id) thread.answeredChecks = { id, questions: [] }
        const { questions } = thread.answeredChecks
        questions.push(question)
        if (questions.length > 16) questions.shift()
      },
    }
  }

  async steer(thread, input, { signal } = {}) {
    if (thread.starting) await thread.starting
    signal?.throwIfAborted()
    const expectedTurnId = thread.turnId
    if (!expectedTurnId || thread.dead || !this.peer || this.threads.get(thread.dshSessionId) !== thread) throw new Error('The Codex turn has already ended.')
    const blocks = Array.isArray(input) ? input : [{ type: 'text', text: String(input ?? '') }]
    const params = { threadId: thread.threadId, expectedTurnId, input: userInput(thread, blocks) }
    if (thread.privateChat) params.clientUserMessageId = randomUUID()
    let result
    try {
      result = await this.peer.request('turn/steer', params, { signal, timeout: 15_000 })
    } catch (error) {
      // An explicit refusal is safe to carry across the turn boundary.
      // Loss of the acknowledgement after dispatch is not a refusal.
      if (Number.isInteger(error?.code) || signal?.aborted) throw error
      throw Object.assign(new Error('Unconfirmed Codex input', { cause: error }), { deliveryUnknown: true })
    }
    if (result?.turnId !== undefined && result.turnId !== expectedTurnId) throw Object.assign(new Error('Unexpected Codex turn.'), { deliveryUnknown: true })
  }

  async cancel(thread) {
    thread.answeredChecks = undefined
    if (thread.starting) await thread.starting.catch(() => {})
    if (thread.interrupting) return thread.interrupting
    if (!thread.turnId || thread.dead) return
    const turnId = thread.turnId
    thread.turnId = undefined
    thread.awaitingPrompt = true
    thread.interrupting = this.peer?.request('turn/interrupt', { threadId: thread.threadId, turnId }, { timeout: 15_000 }).catch(() => {})
    try { await thread.interrupting } finally { thread.interrupting = undefined }
  }

  // A shared app-server can retain a loaded thread and ignore new MCP
  // settings on resume. Keep its listener inert until the same thread returns.
  parkMcp(sessionId, mcp) {
    const thread = this.threads.get(sessionId)
    if (!thread?.threadId || thread.dead || thread.mcp !== mcp || !this.child || this.child.killed) return false
    mcp.detach()
    const parked = { threadId: thread.threadId, child: this.child, mcp }
    this.idleMcp.set(sessionId, parked)
    // Unsubscribing can leave the thread loaded. Retire its endpoint only
    // after explicit confirmation, or when its process exits.
    parked.released = this.peer.request('thread/unsubscribe', { threadId: thread.threadId }, { timeout: 5_000 })
      .then(reply => { if (reply?.status === 'notLoaded') this.dropMcp(sessionId, parked) })
      .catch(() => {})
    return true
  }

  dropMcp(sessionId, parked) {
    if (this.idleMcp.get(sessionId) !== parked) return
    this.idleMcp.delete(sessionId)
    parked.mcp.close()
  }

  async takeMcp(sessionId, threadId) {
    const parked = this.idleMcp.get(sessionId)
    if (!parked) return
    await parked.released
    if (this.idleMcp.get(sessionId) !== parked) return
    this.idleMcp.delete(sessionId)
    if (parked.threadId === threadId && this.child === parked.child && !this.child.killed) return parked.mcp
    parked.mcp.close()
  }

  closeMcp() {
    for (const { mcp } of this.idleMcp.values()) mcp.close()
    this.idleMcp.clear()
    for (const thread of this.threads.values()) thread.mcp?.close()
  }

  // The adapter stopped reading this thread: a later open starts a new queue, or
  // the pump that waits on this one would swallow its first event.
  forget(dshSessionId) {
    this.threads.delete(dshSessionId)
  }

  async listModels() {
    const peer = await this.ensure()
    const reply = await peer.request('model/list', {}, { timeout: 30_000 })
    return (reply?.data ?? reply?.models ?? []).map((entry) => {
      const model = {
        id: String(entry.id ?? entry.model),
        name: String(entry.displayName ?? entry.name ?? entry.id ?? entry.model),
      }
      // The app-server advertises the levels each model takes. Its default is
      // left out on purpose: DSH would send it on every turn, and the level the
      // user set in their Codex config (model_reasoning_effort) would stop
      // applying. A Bot without a level of its own keeps the CLI's.
      const efforts = (entry.supportedReasoningEfforts ?? []).map(option => ({
        id: String(option.reasoningEffort ?? option),
        name: String(option.reasoningEffort ?? option),
        ...(option.description ? { description: String(option.description) } : {}),
      }))
      if (efforts.length === 0) return model
      return { ...model, reasoning: { efforts } }
    })
  }

  async close() {
    this.closeMcp()
    const child = this.child
    this.child = undefined
    this.starting = undefined
    this.peer = undefined
    if (child !== undefined) {
      child.kill('SIGTERM')
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 5_000).unref?.()
    }
  }
}

const activityOf = item => {
  const kind = item.type === 'commandExecution' ? (item.command ?? 'command')
    : item.type === 'fileChange' ? 'edit'
      : item.type === 'mcpToolCall' ? (item.tool ?? 'tool')
        : (item.title ?? item.type)
  return String(kind).split('\n')[0].slice(0, 120)
}
const detailText = params => [params?.command, params?.reason, JSON.stringify(params?.changes ?? params?.patch ?? '')].filter(Boolean).join('\n').slice(0, 4_000)
