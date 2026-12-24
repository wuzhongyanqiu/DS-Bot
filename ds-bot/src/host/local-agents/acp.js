// The Agent Client Protocol engine: one child process per route, ACP over
// stdio. A process multiplexes sessions: each DS Bot Session maps to one ACP
// session, created or resumed with our loopback MCP server attached.
import { fileURLToPath } from 'node:url'
import { JsonRpcPeer, wireProcess, EventQueue } from './jsonrpc.js'
import { cleanEnv, spawnAgent } from './discover.js'
import { acpMode } from './engines.js'
import { toAcpBlocks } from './images.js'

const CLIENT = { name: 'ds-bot', version: '1' }
// DS Bot's loopback MCP server, which carries the Bot's team tools.
const MCP_SERVER = 'dsbot'
const STDIO_MCP_BRIDGE = fileURLToPath(new URL('./mcp-stdio-bridge.mjs', import.meta.url))

// Events a driver reports, normalized for the adapter:
// {type:'text'|'thought',text} | {type:'activity',text} (one compact line of the
// agent's own work) | {type:'permission',id,action,detail,options,changes,reply} |
// {type:'done',reason} | {type:'error',error} | {type:'usage',usage}
export class AcpEngine {
  constructor(route, engine, { findExecutable }) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.child = undefined
    this.peer = undefined
    this.sessions = new Map()
    this.caps = {}
    // The modes and options this CLI listed last, for a reply that lists none.
    this.listed = { modes: [], configOptions: [] }
    this.mcpMountGraceMs = engine?.mcpMountGraceMs ?? 1_500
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
    const bin = this.engine.command.startsWith('/') || this.engine.command.startsWith('~')
      ? this.findExecutable(this.engine.command)
      : this.findExecutable(this.engine.command)
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    const child = spawnAgent(bin, this.engine.args ?? [], {
      env: cleanEnv(this.engine.env ?? {}),
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    })
    this.child = child
    const peer = this.peer = new JsonRpcPeer(line => child.stdin.write(`${JSON.stringify(line)}\n`))
    wireProcess(child, peer)
    child.on('error', error => peer.close(error))
    child.on('exit', (code, signal) => {
      peer.close(new Error(`${this.engine.name} exited${signal ? ` (${signal})` : code !== null ? ` (${code})` : ''}`))
      // A process close() let go of must not take the one that replaced it along.
      if (this.child !== child) return
      this.child = undefined
      this.peer = undefined
      for (const session of this.sessions.values()) {
        session.dead = true
        session.push({ type: 'error', error: new Error(`${this.engine.name} exited`) })
      }
    })
    peer.notificationHandler = (method, params) => this.onNotice(method, params)
    peer.requestHandler = (method, params) => this.onRequest(method, params)
    const reply = await peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: CLIENT,
    }, { timeout: 30_000 })
    const antigravity = /antigravity/i.test(String(reply?.agentInfo?.name ?? ''))
      || reply?.agentCapabilities?._meta?.antigravity !== undefined
    this.caps = {
      mcpHttp: reply?.agentCapabilities?.mcpCapabilities?.http === true,
      mcpSse: reply?.agentCapabilities?.mcpCapabilities?.sse === true,
      promptImage: reply?.agentCapabilities?.promptCapabilities?.image !== false,
      eagerMcp: antigravity || this.engine.verifyMcpMount === true,
    }
    return peer
  }

  sessionFor(dshSessionId) {
    let session = this.sessions.get(dshSessionId)
    // A session whose process exited keeps its queue and, with it, the pump
    // still waiting there: a reopened session needs a fresh one.
    if (session === undefined || session.dead) {
      const queue = new EventQueue()
      session = { dshSessionId, acpSessionId: undefined, dead: false, modes: [], toolCalls: new Map(), push: event => queue.push(event), next: () => queue.next() }
      this.sessions.set(dshSessionId, session)
    }
    return session
  }

  onNotice(method, params) {
    if (method !== 'session/update') return
    const update = params?.update ?? {}
    const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId)
    if (session === undefined) return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': session.push({ type: 'text', text: textOf(update.content) }); break
      case 'agent_thought_chunk': session.push({ type: 'thought', text: textOf(update.content) }); break
      case 'tool_call':
      case 'tool_call_update': {
        // A permission request names the call only by id; its title, kind and
        // input came with the call's own updates, so they are kept here.
        const id = update.toolCallId
        const known = id === undefined ? undefined : session.toolCalls.get(id)
        const call = mergeCall(known, update)
        if (id !== undefined) session.toolCalls.set(id, call)
        const own = ownToolCall(call)
        if (known === undefined) session.push({ type: 'activity', text: `▸ ${describeCall(call)}`, own })
        else if (update.status === 'failed' && known.status !== 'failed') session.push({ type: 'activity', text: `▸ ${describeCall(call)} — failed`, own })
        else session.push({ type: 'heartbeat' })
        break
      }
      case 'plan': session.push({ type: 'thought', text: planText(update.entries) }); break
      case 'usage_update': {
        const usage = usageOf(update)
        if (usage !== undefined) session.push({ type: 'usage', usage })
        break
      }
      default: break
    }
  }

  // Agent → client requests: permission prompts bridge to the approval tool;
  // the rest are refused — we hold no editor or terminal of our own.
  onRequest(method, params) {
    if (method === 'session/request_permission') {
      const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId)
      if (session === undefined) return Promise.reject({ code: -32603, message: 'unknown session' })
      const options = (params?.options ?? []).map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind }))
      const call = callOf(session, params?.toolCall)
      // Cursor and Devin ask before every MCP tool call. A call to DS Bot's own server
      // is approved once here: toolsFor() already narrowed what the Bot may call.
      // Other tools, and an agent that offers no one-time allow, still ask.
      const once = ownToolCall(call) ? options.find(option => option.kind === 'allow_once') : undefined
      if (once !== undefined) return Promise.resolve({ outcome: { outcome: 'selected', optionId: once.optionId } })
      const action = describeCall(call)
      return new Promise((resolve) => {
        const id = `perm-${Math.random().toString(36).slice(2)}`
        const reply = (optionId) => {
          if (optionId === null) resolve({ outcome: { outcome: 'cancelled' } })
          else resolve({ outcome: { outcome: 'selected', optionId } })
        }
        session.push({
          type: 'permission', id, reply,
          action,
          detail: detailText(call, action),
          options,
          changes: CHANGE_KINDS.has(call.kind),
        })
      })
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  // A new or resumed ACP session for one DS Bot Session.
  async open(dshSessionId, { cwd, mcp, resumeId, preset, model }) {
    let peer = await this.ensure()
    let session = this.sessionFor(dshSessionId)
    const openOnce = async (activePeer, loadId) => {
      const mcpServers = serversFor(mcp, this.caps)
      const params = { cwd, mcpServers }
      const mountBefore = mcp?.mountCount ?? 0
      let reply
      session.resumed = false
      if (loadId !== undefined) {
        try {
          reply = await activePeer.request('session/load', { ...params, sessionId: loadId }, { timeout: 30_000 })
          session.resumed = true
        } catch {
          reply = await activePeer.request('session/new', params, { timeout: 60_000 })
        }
      } else {
        reply = await activePeer.request('session/new', params, { timeout: 60_000 })
      }
      const mounted = mcp === undefined || mcpServers.length === 0 || this.caps.eagerMcp !== true
        || typeof mcp.waitForMount !== 'function'
        || await mcp.waitForMount(mountBefore, this.mcpMountGraceMs)
      return { reply, mounted }
    }
    const respawn = async () => {
      if (this.sessions.size <= 1) await this.close()
      peer = await this.ensure()
      session = this.sessionFor(dshSessionId)
    }

    let { reply, mounted } = await openOnce(peer, resumeId)
    if (!mounted) {
      // Eager-MCP ACP agents (such as Antigravity CLI) mount MCP best-effort
      // and return a session id even when dsbot failed to attach. Respawn and
      // retry once; if session/load still skips dsbot, fall back to session/new
      // so the adapter replays context into a session with dsbot mounted.
      const hadResume = resumeId !== undefined && session.resumed === true
      await respawn()
      ;({ reply, mounted } = await openOnce(peer, hadResume ? resumeId : undefined))
      if (!mounted && hadResume) {
        await respawn()
        ;({ reply, mounted } = await openOnce(peer, undefined))
      }
      if (!mounted) {
        if (this.sessions.size <= 1) await this.close()
        throw Object.assign(new Error(`${this.engine.name} opened without mounting the dsbot MCP server`), { code: 'LOCAL_AGENT_MCP_UNMOUNTED' })
      }
    }
    session.acpSessionId = reply?.sessionId ?? (session.resumed ? resumeId : undefined)
    // Some agents list nothing on session/load: the session reads what this CLI
    // listed before rather than guessing a mode.
    const listed = this.remember(reply)
    session.configOptions = listed.configOptions
    session.modes = listed.modes
    // The preset maps to a mode only once the agent has listed its own.
    const mode = acpMode(preset, session.modes)
    if (mode !== undefined) await this.setOption(session, 'mode', mode).catch(() => {})
    // A model the agent does not take fails the turn: going on would answer with a
    // model the user did not pick.
    if (model !== undefined && model !== 'default') {
      await this.setOption(session, 'model', model).catch((error) => {
        throw Object.assign(new Error(`${this.engine.name} did not switch to the model ${model}: ${error?.message ?? error}. Pick another model in the Bot's settings.`), { code: 'LOCAL_AGENT_MODEL' })
      })
    }
    return session
  }

  async setOption(session, category, value) {
    const peer = await this.ensure()
    try {
      const configId = configOptionsOf(session.configOptions ?? [], category)?.id ?? category
      await peer.request('session/set_config_option', { sessionId: session.acpSessionId, configId, value }, { timeout: 15_000 })
    } catch (error) {
      // An agent from before config options takes its mode/model through dedicated methods.
      if (category === 'mode') {
        await peer.request('session/set_mode', { sessionId: session.acpSessionId, modeId: value }, { timeout: 15_000 }).catch(() => {})
        return
      }
      if (category === 'model') {
        await peer.request('session/set_model', { sessionId: session.acpSessionId, modelId: value }, { timeout: 15_000 })
        return
      }
      throw error
    }
  }

  async prompt(session, blocks, { signal }) {
    const peer = await this.ensure()
    const prompt = toAcpBlocks(blocks, { supportsImage: this.caps.promptImage !== false })
    const reply = peer.request('session/prompt', { sessionId: session.acpSessionId, prompt }, { signal, timeout: 0 })
    reply.then(
      result => session.push({ type: 'done', reason: result?.stopReason ?? 'end_turn' }),
      error => session.push({ type: 'error', error }),
    )
    return reply
  }

  cancel(session) {
    this.peer?.notify('session/cancel', { sessionId: session.acpSessionId })
  }

  // The adapter stopped reading this session: a later open starts a new queue, or
  // the pump that waits on this one would swallow its first event.
  forget(dshSessionId) {
    this.sessions.delete(dshSessionId)
  }

  async close() {
    const child = this.child
    this.child = undefined
    this.starting = undefined
    this.peer = undefined
    if (child !== undefined) {
      child.kill('SIGTERM')
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 5_000).unref?.()
    }
  }

  remember(reply) {
    const configOptions = reply?.configOptions
    const modes = reply?.modes?.availableModes ?? configOptionsOf(configOptions ?? [], 'mode')?.options
    if (configOptions !== undefined || modes !== undefined) this.listed = { configOptions: configOptions ?? [], modes: modes ?? [] }
    return this.listed
  }

  // Models the agent advertises on a probe session (configOptions 'model' or models.availableModels).
  async listModels({ cwd, mcp }) {
    const peer = await this.ensure()
    const probe = await peer.request('session/new', { cwd, mcpServers: serversFor(mcp, this.caps) }, { timeout: 60_000 })
    this.remember(probe)
    const option = configOptionsOf(probe?.configOptions ?? [], 'model')
    if (option?.options?.length) {
      return option.options.map(entry => ({ id: String(entry.id ?? entry.value ?? entry.name), name: String(entry.name ?? entry.id ?? entry.value) }))
    }
    const available = probe?.models?.availableModels ?? []
    return available.map(entry => ({ id: String(entry.modelId ?? entry.id ?? entry.name), name: String(entry.name ?? entry.modelId ?? entry.id) }))
  }
}

export const serversFor = (mcp, caps = { mcpHttp: true }) => {
  if (mcp === undefined) return []
  if (caps.mcpHttp === true) {
    return [{ type: 'http', name: MCP_SERVER, url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] }]
  }
  return [{
    name: MCP_SERVER,
    command: process.execPath,
    args: [STDIO_MCP_BRIDGE],
    env: [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'DSBOT_MCP_URL', value: mcp.url },
      { name: 'DSBOT_MCP_TOKEN', value: mcp.token },
    ],
  }]
}
const OWN_RUN_TITLE = new RegExp(`^Run mcp_${MCP_SERVER}_[\\w.-]+$`)
// ACP has no field for the MCP server of a call, so each agent says it its own way:
// Cursor in the call's input, Devin in the permission rule the request names,
// and stdio-MCP agents (such as Antigravity) in the tool name, title, or call_mcp_tool ServerName.
export const ownToolCall = (call) => {
  if (call?.rawInput?.providerIdentifier === MCP_SERVER) return true
  if (call?.name === 'call_mcp_tool' && (call?.rawInput?.ServerName ?? call?.args?.ServerName) === MCP_SERVER) return true
  if (String(call?._meta?.['cognition.ai/permissionRule'] ?? '').startsWith(`mcp__${MCP_SERVER}__`)) return true
  const name = String(call?.name ?? '')
  if (name.startsWith(`mcp_${MCP_SERVER}_`) || name.startsWith(`mcp__${MCP_SERVER}__`)) return true
  const title = String(call?.title ?? '').trim()
  return title.startsWith(`${MCP_SERVER}:`)
    || title.startsWith(`mcp__${MCP_SERVER}__`)
    || title.startsWith(`mcp_${MCP_SERVER}_`)
    || OWN_RUN_TITLE.test(title)
}
const configOptionsOf = (options, category) => options.find(option => (option.category ?? option.id) === category)
const textOf = content => (Array.isArray(content) ? content : [content]).filter(block => block?.type === 'text').map(block => block.text).join('')
const planText = entries => (entries ?? []).map(entry => `- ${entry.content ?? entry.title ?? ''}`).join('\n')
const mergeCall = (known, update) => ({
  ...known,
  ...Object.fromEntries(Object.entries(update).filter(([key, value]) => key !== 'sessionUpdate' && value !== undefined && value !== null)),
})
const callOf = (session, toolCall) => mergeCall(toolCall?.toolCallId === undefined ? undefined : session.toolCalls.get(toolCall.toolCallId), toolCall ?? {})
// ACP tool kinds that change files or run something.
const CHANGE_KINDS = new Set(['edit', 'delete', 'move', 'execute'])
const VERBS = { read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', search: 'Search', execute: 'Run', think: 'Think', fetch: 'Fetch' }
const inputOf = call => (call.rawInput !== null && typeof call.rawInput === 'object' ? call.rawInput : {})
// One line a person can act on: what kind of action, on what.
export const describeCall = (call) => {
  const input = inputOf(call)
  const command = input.command ?? input.cmd
  const target = typeof command === 'string' ? `\`${command.length > 160 ? `${command.slice(0, 157)}…` : command}\``
    : (call.locations ?? []).map(location => location?.path).filter(Boolean).join(', ')
      || input.path || input.file_path || input.url || input.query || input.pattern || ''
  const verb = VERBS[call.kind]
  const title = typeof call.title === 'string' && call.title.trim() !== '' ? call.title.trim() : undefined
  if (title !== undefined && (target === '' || title.includes(String(target).replaceAll('`', '')))) return title
  if (verb !== undefined && target !== '') return `${verb} ${target}`
  return [title ?? verb ?? 'Use a tool', target].filter(Boolean).join(': ')
}
// What the card adds under its one-line action: the call's other inputs, one
// per line; what the action line already says is not repeated.
const detailText = (call, action = '') => {
  const lines = Object.entries(inputOf(call))
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])
    .filter(([, value]) => !action.includes(value))
    .map(([key, value]) => `${key}: ${value}`)
  const paths = (call.locations ?? []).map(location => location?.path).filter(path => path && !action.includes(path))
  if (paths.length > 0) lines.push(paths.join(', '))
  return lines.join('\n').slice(0, 4_000)
}
const usageOf = update => {
  const used = update.used ?? update
  const input = used.inputTokens ?? used.input_tokens
  const output = used.outputTokens ?? used.output_tokens
  if (typeof input !== 'number' && typeof output !== 'number') return undefined
  return { inputTokens: input ?? 0, outputTokens: output ?? 0 }
}
