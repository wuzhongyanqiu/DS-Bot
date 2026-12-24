// Offline Antigravity ACP test fixture simulating agy 1.5.30 MCP mounting and
// prompt recording. Behavior is controlled via a shared JSON state file so
// respawned child processes observe cross-process failure counters:
//   --state <path>  state JSON { loadMountDrops, newMountDrops, alwaysDropLoad,
//                                alwaysDropAll, mountDelayMs, prompts: [], events: [] }
import { readFileSync, writeFileSync } from 'node:fs'

const argOf = (flag) => {
  const at = process.argv.indexOf(flag)
  return at === -1 ? undefined : process.argv[at + 1]
}
const statePath = argOf('--state')

const readState = () => {
  if (!statePath) return {}
  try { return JSON.parse(readFileSync(statePath, 'utf8')) } catch { return {} }
}
const mutateState = (fn) => {
  const current = readState()
  const result = fn(current)
  if (statePath) writeFileSync(statePath, JSON.stringify(current))
  return result
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32601, message } })
const update = (sessionId, data) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: data } })

const sessions = new Map()
let nextId = 0

async function mountMcp(server) {
  if (!server?.url) return false
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${server.token}` }
  const post = (body) => fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) })
  await post({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} })
  await post({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agy-fixture', version: '1.5.30' } } })
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  const listed = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
  return listed.ok
}

async function mcpCall(server, name, args) {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${server.token}` }
  const response = await fetch(server.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name, arguments: args } }),
  })
  const text = await response.text()
  const line = text.split('\n').map(row => row.trim()).find(row => row.startsWith('data: ') && row.includes('"result"'))
  return JSON.parse(line.slice(6)).result
}

function parseServer(params) {
  const entry = (params.mcpServers ?? []).find(item => item.name === 'dsbot')
  if (!entry) return undefined
  const auth = (entry.headers ?? []).find(header => header.name === 'Authorization')?.value ?? ''
  return { url: entry.url, token: auth.replace(/^Bearer\s+/i, '') }
}

async function maybeMount(kind, session, server) {
  const decision = mutateState((st) => {
    st.events ??= []
    if (st.alwaysDropAll) {
      st.events.push({ pid: process.pid, kind, mounted: false, reason: 'alwaysDropAll' })
      return { mount: false, delayMs: 0 }
    }
    if (kind === 'load' && st.alwaysDropLoad) {
      st.events.push({ pid: process.pid, kind, mounted: false, reason: 'alwaysDropLoad' })
      return { mount: false, delayMs: 0 }
    }
    if (kind === 'load' && (st.loadMountDrops ?? 0) > 0) {
      st.loadMountDrops -= 1
      st.events.push({ pid: process.pid, kind, mounted: false, reason: 'loadMountDrop' })
      return { mount: false, delayMs: 0 }
    }
    if (kind === 'new' && (st.newMountDrops ?? 0) > 0) {
      st.newMountDrops -= 1
      st.events.push({ pid: process.pid, kind, mounted: false, reason: 'newMountDrop' })
      return { mount: false, delayMs: 0 }
    }
    const delayMs = st.mountDelayMs ?? 0
    st.events.push({ pid: process.pid, kind, mounted: true, delayMs })
    return { mount: true, delayMs }
  })
  if (!decision.mount || !server) return
  if (decision.delayMs > 0) {
    setTimeout(() => {
      void mountMcp(server).then((ok) => { if (ok) session.mountedMcp = server }).catch(() => {})
    }, decision.delayMs).unref?.()
    return
  }
  const ok = await mountMcp(server).catch(() => false)
  if (ok) session.mountedMcp = server
}

async function handlePrompt(session, prompt, requestId) {
  const text = (prompt ?? []).map(block => block.text ?? '').join('\n')
  mutateState((st) => {
    st.prompts ??= []
    st.prompts.push({ pid: process.pid, sessionId: session.id, text, mounted: session.mountedMcp !== undefined })
  })
  if (text.includes('call-dsbot')) {
    if (!session.mountedMcp) {
      update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'error: server name dsbot not found' } })
      reply(requestId, { stopReason: 'end_turn' })
      return
    }
    const result = await mcpCall(session.mountedMcp, 'message_bot', { to: 'Chief', message: 'ping' })
    const out = (result.content ?? []).map(block => block.text).join('')
    update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `dsbot ok: ${out}` } })
    reply(requestId, { stopReason: 'end_turn' })
    return
  }
  update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo: ${text}` } })
  reply(requestId, { stopReason: 'end_turn' })
}

let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    const { id, method, params = {} } = message
    void (async () => {
      switch (method) {
        case 'initialize':
          reply(id, {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              mcpCapabilities: { http: true, sse: false },
              _meta: { antigravity: { tier: true } },
            },
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
            authMethods: [],
          })
          break
        case 'session/new': {
          const session = { id: `agy-${process.pid}-${++nextId}`, mountedMcp: undefined }
          sessions.set(session.id, session)
          await maybeMount('new', session, parseServer(params))
          reply(id, {
            sessionId: session.id,
            configOptions: [
              { id: 'model', category: 'model', name: 'Model', options: [{ id: 'default', name: 'Default' }] },
              { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'accept-edits', options: [{ value: 'accept-edits', name: 'accept-edits' }] },
            ],
          })
          break
        }
        case 'session/load': {
          const session = sessions.get(params.sessionId) ?? { id: params.sessionId, mountedMcp: undefined }
          sessions.set(session.id, session)
          await maybeMount('load', session, parseServer(params))
          reply(id, { sessionId: session.id })
          break
        }
        case 'session/set_config_option':
        case 'session/set_mode':
          reply(id, {})
          break
        case 'session/prompt':
          await handlePrompt(sessions.get(params.sessionId) ?? { id: params.sessionId }, params.prompt, id)
          break
        case 'session/cancel':
          break
        default:
          if (id !== undefined) fail(id, `method not found: ${method}`)
      }
    })()
  }
})
