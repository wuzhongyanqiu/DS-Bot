import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bridgeTools } from '../src/host/local-agents/index.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'

test('Codex bridges only scoped team, authorized MCP and enabled computer tools and rechecks every call', async t => {
  const agent = { id: 'private' }
  const bot = { capabilities: ['docs'] }
  const items = { docs: { kind: 'mcp', transport: 'stdio', approved: true } }
  const tools = ['list_bots', 'mcp__docs__read', 'mcp__profile__lookup', 'cua', 'computer_handoff', 'bash', 'run_code', 'approve_agent_action'].map(name => ({ name }))
  let current = tools
  const rt = {
    ctx: { get: () => new Map([[agent.id, agent]]), tools: { schemas: () => current } },
    state: { capabilities: { items } }, teamTools: [{ name: 'list_bots' }, { name: 'hidden' }],
    botOf: () => bot, selfOf: () => 'self', isBotSession: () => true,
    canUseComputer: () => true, expandCapabilities: names => new Set(names),
  }
  const list = (id = agent.id) => bridgeTools(rt, { sessionId: id, tools, provider: 'local-codex-cli' })
  assert.deepEqual(list().map(tool => tool.name), tools.slice(0, 5).map(tool => tool.name))
  assert.deepEqual(list('other'), [])
  const calls = []
  const loop = new LoopbackMcp(list, async ({ name }) => { calls.push(name); return { text: 'ok' } })
  await loop.listen()
  t.after(() => { loop.close(); loop.server.closeAllConnections() })
  const invoke = async name => {
    const result = await fetch(loop.url, {
      method: 'POST', headers: { authorization: 'Bearer ' + loop.token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }),
    })
    return result.text()
  }
  for (const name of ['list_bots', 'mcp__docs__read', 'cua']) assert.match(await invoke(name), /"text":"ok"/)
  rt.canUseComputer = () => false
  items.docs.approved = false
  current = tools.slice(1)
  for (const name of ['list_bots', 'cua', 'computer_handoff', 'mcp__docs__read', 'bash', 'unknown']) assert.match(await invoke(name), /unavailable/)
  items.docs.approved = true
  bot.capabilities = []
  assert.match(await invoke('mcp__docs__read'), /unavailable/)
  bot.isolation = true
  assert.deepEqual(list(), [])
  assert.deepEqual(calls, ['list_bots', 'mcp__docs__read', 'cua'])
})

test('native Codex MCP prompts require one explicit decision in their own private turn', async () => {
  const engine = new CodexEngine('local-codex-cli', {}, {})
  const thread = engine.threadFor('one')
  Object.assign(thread, { threadId: 'thread', privateChat: true, turnId: 'active', mode: 'workspace-write' })
  const ask = extra => engine.onRequest('mcpServer/elicitation/request', {
    threadId: 'thread', turnId: 'active', serverName: 'sample', mode: 'form', requestedSchema: { properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read' }, ...extra,
  })
  for (const decision of [null, 'accept']) {
    const result = ask()
    const event = await thread.next()
    assert.equal(event.explicit, true)
    event.reply(decision)
    assert.equal((await result).action, decision ?? 'decline')
  }
  await assert.rejects(ask({ turnId: 'stale' }))
  await assert.rejects(ask({ requestedSchema: { properties: { account: {} } } }))
  thread.mode = 'read-only'
  await assert.rejects(ask())
})
