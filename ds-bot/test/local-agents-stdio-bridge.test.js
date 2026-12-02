import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { ownToolCall, serversFor } from '../src/host/local-agents/acp.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { ENGINES, acpMode, isLocalAgentRoute } from '../src/host/local-agents/engines.js'
import { badgeOf, isLocalRoute } from '../src/client/agent-routes.js'

const BRIDGE = fileURLToPath(new URL('../src/host/local-agents/mcp-stdio-bridge.mjs', import.meta.url))

test('Antigravity CLI (local-agy-cli) is registered across host engines and client badges', () => {
  assert.equal(isLocalAgentRoute('local-agy-cli'), true)
  assert.equal(isLocalRoute('local-agy-cli/default'), true)
  assert.equal(ENGINES['local-agy-cli']?.command, 'agy')
  assert.deepEqual(ENGINES['local-agy-cli']?.args, ['acp'])
  assert.deepEqual(badgeOf('local-agy-cli'), ['AG', 'blue'])
  assert.equal(acpMode('workspace-write', [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }]), 'accept-edits')
  assert.equal(acpMode('danger-full-access', [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }]), 'auto')
  assert.equal(acpMode('read-only', [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }]), 'plan')
})

test('mcp-stdio-bridge forwards initialize, tools/list, and SSE tools/call to LoopbackMcp', async (t) => {
  const mcp = new LoopbackMcp(
    () => [{ name: 'message_bot', description: 'Message a teammate', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
    async ({ name, arguments: args }) => ({ text: `${name}:${args.text}`, isError: false }),
  )
  await mcp.listen()
  t.after(() => mcp.close())

  const child = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, DSBOT_MCP_URL: mcp.url, DSBOT_MCP_TOKEN: mcp.token },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => child.kill())

  let buf = ''
  const pending = new Map()
  const stray = []
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)
        pending.delete(msg.id)
        resolve(msg)
      } else {
        stray.push(msg)
      }
    }
  })

  const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5_000)
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })

  const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.equal(init.result?.serverInfo?.name, 'ds-bot')

  // Mirror strict MCP clients (e.g. Go SDK in agy acp): send notifications/initialized
  // right before tools/list and verify no stray JSON-RPC frame is emitted on stdout.
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

  const list = await rpc(2, 'tools/list')
  assert.deepEqual(list.result?.tools?.map(tool => tool.name), ['message_bot'])

  const call = await rpc(3, 'tools/call', { name: 'message_bot', arguments: { text: 'hello-from-agy' } })
  assert.equal(call.result?.isError, false)
  assert.equal(call.result?.content?.[0]?.text, 'message_bot:hello-from-agy')
  assert.deepEqual(stray, [])
})

test('LoopbackMcp returns 202 with empty body for JSON-RPC notifications', async (t) => {
  const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
  await mcp.listen()
  t.after(() => {
    mcp.close()
    mcp.server.closeAllConnections()
  })

  const res = await fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  assert.equal(res.status, 202)
  assert.equal(await res.text(), '')
})

test('serversFor sets ELECTRON_RUN_AS_NODE=1 when spawning the stdio MCP bridge', () => {
  const [server] = serversFor({ url: 'http://127.0.0.1:4321/mcp', token: 'tok' }, { mcpHttp: false })
  assert.equal(server.name, 'dsbot')
  assert.equal(server.command, process.execPath)
  assert.deepEqual(server.args, [BRIDGE])
  assert.deepEqual(server.env, [
    { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
    { name: 'DSBOT_MCP_URL', value: 'http://127.0.0.1:4321/mcp' },
    { name: 'DSBOT_MCP_TOKEN', value: 'tok' },
  ])
})

test('ownToolCall matches Antigravity eager and lazy dsbot calls without matching arbitrary commands', () => {
  assert.equal(ownToolCall({ name: 'mcp_dsbot_list_bots', title: 'Run mcp_dsbot_list_bots' }), true)
  assert.equal(ownToolCall({ title: 'Run mcp_dsbot_message_bot' }), true)
  assert.equal(ownToolCall({ title: 'mcp_dsbot_remember' }), true)
  assert.equal(ownToolCall({ name: 'call_mcp_tool', title: 'MCP Tool list_bots', rawInput: { ServerName: 'dsbot', ToolName: 'list_bots', Arguments: {} } }), true)
  assert.equal(ownToolCall({ name: 'call_mcp_tool', title: 'MCP Tool search', rawInput: { ServerName: 'github', ToolName: 'search', Arguments: {} } }), false)
  assert.equal(ownToolCall({ name: 'mcp_github_search', title: 'Run mcp_github_search' }), false)
  assert.equal(ownToolCall({ name: 'run_command', title: 'Run echo mcp_dsbot_bypass && rm -rf /' }), false)
  assert.equal(ownToolCall({ name: 'edit_file', title: 'Edit mcp_dsbot_notes.md' }), false)
})
