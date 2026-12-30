// A fake Codex app-server for tests: `codex app-server --listen stdio://`
// dialect, newline JSON-RPC. The turn's first text picks the behavior:
//   "ask"      -> an approval request the client must answer
//   "elicit <server> <kind>" -> an MCP tool-call approval (mcpServer/elicitation/request)
//                 from <server>, with _meta.codex_approval_kind <kind>; the answer
//                 comes back as the agentMessage, as JSON
//   otherwise  -> an activity item, an agentMessage, turn/completed
// `--exit-after-turn` exits once a turn completes, and `--text-only` sends no
// activity items first: a test can then tell whether the one text event reached
// the client. `--record <file>` appends the params of thread/start and thread/resume,
// so a test can check the shape the client sent without a model call.
import { appendFileSync } from 'node:fs'
const exitAfterTurn = process.argv.includes('--exit-after-turn')
const textOnly = process.argv.includes('--text-only')
const recordAt = process.argv.indexOf('--record')
const recordPath = recordAt === -1 ? undefined : process.argv[recordAt + 1]
const record = (method, params) => {
  if (recordPath !== undefined) appendFileSync(recordPath, `${JSON.stringify({ method, params })}\n`)
}
// The fields Codex 0.166's app-server takes on thread/start and thread/resume
// (from `codex app-server generate-json-schema`). The real server drops any
// other field without a word, so the fake refuses it instead.
const THREAD_START = ['approvalPolicy', 'approvalsReviewer', 'baseInstructions', 'config', 'cwd', 'developerInstructions', 'ephemeral', 'model', 'modelProvider', 'personality', 'sandbox', 'serviceName', 'serviceTier', 'sessionStartSource', 'threadSource']
const THREAD_RESUME = ['approvalPolicy', 'approvalsReviewer', 'baseInstructions', 'config', 'cwd', 'developerInstructions', 'excludeTurns', 'model', 'modelProvider', 'personality', 'sandbox', 'serviceTier', 'threadId']
const unknownField = (params, known) => {
  const extra = Object.keys(params ?? {}).filter(key => !known.includes(key))
  return extra.length === 0 ? undefined : `unknown field ${extra.join(', ')}`
}
const threads = new Map()
let nextId = 0
const requests = new Map()

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const replyError = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32602, message } })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32601, message } })
const notice = (method, params) => send({ jsonrpc: '2.0', method, params })
const ask = (method, params) => new Promise((resolve) => {
  const id = `srv-${++nextId}`
  requests.set(id, resolve)
  send({ jsonrpc: '2.0', id, method, params })
})

// The shape Codex sends before an MCP tool call when approval_policy is on-request.
async function elicitTurn(thread, turnId, text) {
  const [, serverName, kind] = text.match(/elicit (\S+) (\S+)/)
  const answer = await ask('mcpServer/elicitation/request', {
    threadId: thread.id, turnId, serverName, mode: 'form',
    message: 'Allow the dsbot MCP server to run tool "list_bots"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: kind, tool_name: 'list_bots' },
  })
  const shown = answer.error !== undefined ? { error: answer.error.code } : answer.result
  notice('item/completed', { threadId: thread.id, item: { id: 'i1', type: 'agentMessage', text: JSON.stringify(shown) } })
  notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
}

async function dispatch(thread, turnId) {
  const server = thread.params.config.mcp_servers.dsbot
  const post = (method, params) => fetch(server.url, {
    method: 'POST', headers: { ...server.http_headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5_000),
  })
  let text
  try {
    const { result } = await (await post('tools/list')).json()
    if (!result.tools.some(tool => tool.name === 'message_bot')) throw new Error('missing message_bot')
    const response = await post('tools/call', { name: 'message_bot', arguments: { bot: 'Kai', text: 'ping' } })
    const line = (await response.text()).split('\n').find(row => row.startsWith('data: ') && row.includes('"result"'))
    text = JSON.parse(line.slice(6)).result.content[0].text
  } catch (error) {
    text = error.cause?.code ?? error.message
  }
  notice('item/completed', { threadId: thread.id, item: { type: 'agentMessage', text } })
  notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
}

function runTurn(thread, turnId, text, effort) {
  // An asynchronous message can already be complete in the start snapshot.
  const progress = text.includes('replay-progress-message')
  if (progress || text.includes('replay-async-message')) {
    const item = { id: 'notice', type: 'agentMessage', phase: 'final_answer', delivery: 'async',
      text: '本轮只在隔离环境演练回复流程，检查同一消息的起始、完成和恢复通知，确认历史与聊天窗口均只显示一次。保留正常重复内容。' }
    const params = { threadId: thread.id, turnId, item }
    if (progress) {
      const update = { ...params, item: { id: 'update', type: item.type, phase: 'commentary', text: item.text } }
      notice('item/completed', update)
      notice('item/completed', update)
    }
    notice('item/started', params)
    notice('item/completed', params)
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('dispatch-mcp')) return void dispatch(thread, turnId)
  if (text.includes('check-proxy')) {
    const wanted = ['one.example', 'two.example', 'localhost', '127.0.0.1', '::1']
    const bypass = [process.env.NO_PROXY, process.env.no_proxy]
    text = bypass.every(value => wanted.every(host => value?.split(',').includes(host))) ? 'bypass-ok' : 'bypass-failed'
  }
  if (/elicit \S+ \S+/.test(text)) return void elicitTurn(thread, turnId, text)
  // What the thread was opened with, for a test that checks the fields.
  if (text.includes('show-thread')) {
    notice('item/completed', { threadId: thread.id, item: { id: 'i2', type: 'agentMessage', text: JSON.stringify(thread.params ?? {}) } })
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (!textOnly) {
    notice('item/started', { threadId: thread.id, item: { id: 'i1', type: 'commandExecution', command: 'ls' } })
    notice('item/completed', { threadId: thread.id, item: { id: 'i1', type: 'commandExecution', exitCode: 0 } })
  }
  notice('item/completed', { threadId: thread.id, item: { id: 'i2', type: 'agentMessage', text: `ok: ${text.slice(0, 60)} effort=${effort ?? 'none'}` } })
  notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
  if (exitAfterTurn) setTimeout(() => process.exit(0), 50)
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
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      requests.get(message.id)?.(message)
      requests.delete(message.id)
      continue
    }
    const { id, method, params = {} } = message
    switch (method) {
      case 'initialize': reply(id, { userAgent: 'fake-codex' }); break
      case 'initialized': break
      case 'model/list':
        reply(id, {
          data: [{
            id: 'gpt-5.1-codex',
            displayName: 'GPT-5.1 Codex',
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast responses' },
              { reasoningEffort: 'medium', description: 'Balanced speed and depth' },
              { reasoningEffort: 'high', description: 'Deep reasoning' },
            ],
          }],
        })
        break
      case 'thread/start': {
        record('thread/start', params)
        const extra = unknownField(params, THREAD_START)
        if (extra !== undefined) { replyError(id, extra); break }
        const thread = { id: `thr-${++nextId}`, params }
        threads.set(thread.id, thread)
        reply(id, { thread: { id: thread.id } })
        break
      }
      case 'thread/resume': {
        record('thread/resume', params)
        if (process.argv.includes('--forget-thread')) { replyError(id, 'lost thread'); break }
        const extra = unknownField(params, THREAD_RESUME)
        if (extra !== undefined) { replyError(id, extra); break }
        // Loaded threads ignore overrides, including a replacement MCP endpoint.
        const thread = threads.get(params.threadId) ?? { id: params.threadId, params }
        threads.set(thread.id, thread)
        reply(id, { thread: { id: params.threadId } })
        break
      }
      case 'thread/unsubscribe': {
        if (!process.argv.includes('--unload')) { fail(id, 'unsupported'); break }
        threads.delete(params.threadId)
        if (params.threadId === 'thr-1') {
          notice('thread/closed', { threadId: params.threadId })
          reply(id, { status: 'unsubscribed' })
        } else reply(id, { status: 'notLoaded' })
        break
      }
      case 'thread/inject_items': reply(id, {}); break
      case 'turn/start': {
        const thread = threads.get(params.threadId)
        const turnId = `turn-${++nextId}`
        reply(id, { turn: { id: turnId } })
        const text = (params.input ?? []).map(item => item.text ?? '').join('\n')
        setImmediate(() => runTurn(thread ?? { id: params.threadId }, turnId, text, params.effort))
        break
      }
      case 'turn/interrupt': reply(id, {}); break
      case 'turn/steer': reply(id, {}); break
      default: if (id !== undefined) fail(id, `method not found: ${method}`)
    }
  }
})
