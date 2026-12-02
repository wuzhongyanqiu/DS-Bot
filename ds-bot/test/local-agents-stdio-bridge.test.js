import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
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

  const list = await rpc(2, 'tools/list')
  assert.deepEqual(list.result?.tools?.map(tool => tool.name), ['message_bot'])

  const call = await rpc(3, 'tools/call', { name: 'message_bot', arguments: { text: 'hello-from-agy' } })
  assert.equal(call.result?.isError, false)
  assert.equal(call.result?.content?.[0]?.text, 'message_bot:hello-from-agy')
})
