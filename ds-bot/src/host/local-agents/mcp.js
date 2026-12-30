// The loopback MCP server: one per CLI session, Streamable HTTP on 127.0.0.1
// with a random port and a per-session bearer token. It serves only tools
// authorized for this session. The adapter emits each one as a
// DSH tool call and answers here once the result arrives.
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'

const PROTOCOL_VERSION = '2025-03-26'
const KEEPALIVE_MS = 20_000

// Several CLIs refuse schemas with unions, refs or const, so every schema is
// flattened to plain JSON Schema before tools/list.
export function flattenSchema(node) {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(flattenSchema)
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' || key === '$defs' || key === 'definitions' || key === 'const') continue
    if (key === 'oneOf' || key === 'anyOf' || key === 'allOf') {
      const branches = Array.isArray(value) ? value : []
      const first = branches.find(branch => branch?.type !== 'null')
      if (first !== undefined) Object.assign(out, flattenSchema(first))
      continue
    }
    out[key] = flattenSchema(value)
  }
  return out
}

export class LoopbackMcp {
  // onCall(name, args) -> Promise<{text, isError}> runs while the adapter waits
  // for the DSH result; it resolves when the tool call settles.
  constructor(tools, onCall) {
    this.attach(tools, onCall)
    this.calls = new Map()
    this.server = createServer((request, response) => void this.serve(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }))
    this.url = undefined
  }

  async listen() {
    this.token = randomBytes(32).toString('hex')
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject)
        resolve()
      })
    })
    const { port } = this.server.address()
    this.url = `http://127.0.0.1:${port}/mcp`
    return this.url
  }

  // A queued or in-flight tool call that the CLI cancelled, or that an abort
  // must fail instead of leaving the agent waiting.
  failAll(error) {
    for (const call of this.calls.values()) call.settle({ isError: true, text: error.message ?? String(error) })
    this.calls.clear()
  }

  attach(tools, onCall) {
    this.binding = { tools, onCall }
  }

  detach() {
    this.binding = undefined
    this.failAll(new Error('the session is idle'))
  }

  close() {
    this.failAll(new Error('the session closed'))
    this.server.close()
  }

  async serve(request, response) {
    const auth = request.headers.authorization
    if (auth !== `Bearer ${this.token}`) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
      return
    }
    if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
    // An old request may still be uploading when the next session attaches.
    const owner = this.binding
    const body = owner && await readBody(request)
    if (!owner || owner !== this.binding || auth !== `Bearer ${this.token}` || !this.server.listening) {
      response.writeHead(503)
      response.end()
      return
    }
    let message
    try { message = JSON.parse(body) } catch { response.writeHead(400); response.end(); return }
    const messages = Array.isArray(message) ? message : [message]
    // Notifications (no id) and responses (no method) get 202 with no body, per the spec.
    const calls = messages.filter(item => item?.method !== undefined && item?.id !== undefined)
    if (calls.length === 0) { response.writeHead(202); response.end(); return }
    const toolsCall = calls.find(item => item.method === 'tools/call')
    if (toolsCall !== undefined) {
      this.serveCall(toolsCall, response)
      return
    }
    const replies = calls.map(item => this.answer(item)).filter(Boolean)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(Array.isArray(message) ? replies : replies[0]))
  }

  answer({ id, method, params }) {
    switch (method) {
      case 'initialize':
        return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'ds-bot', version: '1' } } }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        const tools = (this.binding?.tools?.() ?? []).map(tool => ({ name: tool.name, description: tool.description ?? '', inputSchema: flattenSchema(tool.parameters ?? { type: 'object', properties: {} }) }))
        this.noteMount()
        return { jsonrpc: '2.0', id, result: { tools } }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
    }
  }

  // Record a completed MCP handshake (tools/list) so eager-MCP ACP engines can
  // detect a silent mount failure during session/load or session/new.
  noteMount() {
    this.mountCount = (this.mountCount ?? 0) + 1
    this.lastMountedAt = Date.now()
    if (this._mountWaiters !== undefined) {
      for (const resolve of this._mountWaiters.splice(0)) resolve(true)
    }
  }

  waitForMount(since = 0, timeoutMs = 1_500) {
    if ((this.mountCount ?? 0) > since) return Promise.resolve(true)
    if (timeoutMs <= 0) return Promise.resolve(false)
    return new Promise((resolve) => {
      const waiters = this._mountWaiters ??= []
      let settled = false
      const done = (ok) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const at = waiters.indexOf(onMount)
        if (at !== -1) waiters.splice(at, 1)
        resolve(ok)
      }
      const onMount = () => {
        if ((this.mountCount ?? 0) > since) done(true)
      }
      const timer = setTimeout(() => done((this.mountCount ?? 0) > since), timeoutMs)
      timer.unref?.()
      waiters.push(onMount)
    })
  }

  // tools/call answers on an SSE stream: progress notifications keep the agent
  // patient while DSH runs the call, then the result arrives on the same stream.
  serveCall({ id, params }, response) {
    if (typeof params?.name !== 'string' || !this.binding.tools().some(tool => tool.name === params.name)) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool unavailable in this session' } }))
      return
    }
    const callId = `mcp-${randomUUID()}`
    const progressToken = params?._meta?.progressToken ?? callId
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (value) => { try { response.write(`data: ${JSON.stringify(value)}\n\n`) } catch {} }
    const entry = {
      progress: 0,
      settle: (result) => {
        // Stop can fail the stream and resolve the pending tool in the
        // same tick. A second write after end emits an async stream error.
        if (!this.calls.delete(callId)) return
        clearInterval(timer)
        if (response.destroyed || response.writableEnded) return
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: result.text }, ...(result.images ?? [])], isError: result.isError === true } })
        response.end()
      },
      cancel: () => entry.settle({ text: 'the call was cancelled', isError: true }),
    }
    const timer = setInterval(() => {
      entry.progress += 1
      send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: entry.progress * KEEPALIVE_MS, message: 'waiting for the tool result' } })
    }, KEEPALIVE_MS)
    timer.unref?.()
    this.calls.set(callId, entry)
    this.binding.onCall({ name: params?.name, arguments: params?.arguments ?? {}, callId })
      .then(entry.settle, error => entry.settle({ isError: true, text: error?.message ?? String(error) }))
  }
}

const readBody = (request) => new Promise((resolve, reject) => {
  let body = ''
  request.setEncoding('utf8')
  request.on('data', chunk => { body += chunk })
  request.on('end', () => resolve(body))
  request.on('error', reject)
})
