import { test } from 'node:test'
import assert from 'node:assert/strict'
import { querySchedules } from '../src/host/im/query-schedules.js'
import { queryThread, streamGroupQueries } from '../src/host/local-agents/group-query.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'

// A fixed catalogue and a spy only. No scheduler is started.
function fixture() {
  const calls = []
  const conn = { botId: 'query', groupQuery: { tasks: {} } }
  const other = { id: 'unrelated', botId: 'other', title: 'PRIVATE', status: 'active', sessionId: 'other' }
  let record
  const rt = {
    save: async () => {},
    async scheduleEndpoint(name, body) {
      calls.push([name, body])
      if (name === 'schedule-create') {
        record = { title: body.title, id: 'local', status: 'active', scheduledAt: '2031-01-01T01:00:00Z', botId: body.target, sessionId: 'group-only' }
      }
      if (name === 'schedule-delete') record = undefined
      return { available: true, tasks: [other, ...(record ? [record] : [])] }
    },
  }
  const as = (member, text, active = () => true) => querySchedules(rt, conn, member, text, active)
  return { as, calls, conn, rt }
}

const daily = { topic: 'Official product changelog', kind: 'daily', time: '09:00' }

test('group subscriptions are always scoped to the authenticated sender and this session', async () => {
  const { as, calls, conn } = fixture()
  const member = as('one', '每天九点查公开更新')
  const { created } = await member.call('query_subscribe', daily)
  assert.equal(created.next, '2031-01-01T01:00:00Z')
  assert.equal(created.when.timeZone, 'Asia/Shanghai')
  assert.equal(created.topic, daily.topic)
  const payload = calls.find(([name]) => name === 'schedule-create')[1]
  assert.equal(payload.target, conn.botId)
  assert.match(payload.prompt, /^WeCom public query [a-f0-9-]{36}$/)
  assert.ok(!payload.prompt.includes(daily.topic))
  const duplicate = await as('one', '每天重复').call('query_subscribe', daily)
  assert.deepEqual(duplicate.existing, created)
  assert.equal(calls.filter(([name]) => name === 'schedule-create').length, 1)
  const other = as('two', '取消 ' + created.reference)
  assert.deepEqual(await other.call('query_list'), { subscriptions: [] })
  assert.ok((await other.call('query_cancel', { reference: created.reference })).error)
  assert.equal(calls.filter(([name]) => name === 'schedule-delete').length, 0)
  const mine = as('one', '取消 ' + created.reference)
  assert.deepEqual(await mine.call('query_list'), { subscriptions: [created] })
  assert.deepEqual(await mine.call('query_cancel', { reference: created.reference }), { cancelled: created.reference })
  assert.deepEqual(calls.at(-1), ['schedule-delete', { id: 'local', sessionId: 'group-only' }])
  assert.deepEqual(conn.groupQuery.tasks, {})
})

test('group subscriptions reject unrequested changes, scripts, cross-target arguments and invalid times', async () => {
  const { as, calls } = fixture()
  assert.ok((await as('one', '找一篇新闻').call('query_subscribe', daily)).error)
  assert.ok((await as('one', 'look it up').call('schedule_edit', { id: 'unrelated' })).error)
  assert.ok((await as('one', '每天查询', () => false).call('query_subscribe', daily)).error)
  for (const patch of [
    { target: 'other' }, { script: 'untrusted' }, { prompt: 'do something else' }, { time: '24:00' },
    { kind: 'weekly', weekdays: [8] }, { kind: 'at', at: '2000-01-01T00:00:00Z' }, { kind: 'every', minutes: 0 },
  ]) assert.ok((await as('one', '每天查询').call('query_subscribe', { ...daily, ...patch })).error)
  assert.ok(calls.every(([name]) => name === 'schedules'))
})

test('group subscriptions validate weekly days and require a successful readback', async () => {
  const { as, rt } = fixture()
  const { created } = await as('one', '工作日更新').call('query_subscribe', { ...daily, kind: 'weekly', weekdays: [5, 1, 2, 1] })
  assert.deepEqual(created.when.weekdays, [1, 2, 5])
  rt.scheduleEndpoint = async () => ({ available: true, tasks: [] })
  const missing = await as('one', '定时查询').call('query_subscribe', daily)
  assert.ok(missing.error)
  assert.equal(missing.created, undefined)
})

test('public Codex runs without owner history, execution environments, other MCPs or approval requests', async () => {
  const { as } = fixture()
  const published = []
  const seen = []
  const calls = []
  const engine = new CodexEngine('local-codex-cli', { groupQuery: true }, {})
  engine.ensure = async () => ({
    async request(method, data) {
      calls.push([method, data])
      if (method === 'config/read') return { config: { mcp_servers: { files: { enabled: true }, desk: { enabled: true } } } }
      if (method === 'thread/start') return { thread: { id: 't' }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never' }
      if (method === 'turn/start') {
        const call = arg => engine.onRequest('item/tool/call', { threadId: 't', tool: 'query_list', arguments: {}, ...arg })
        seen.push(await call({}), await call({ threadId: 'other' }), await call({ tool: 'message_bot' }))
        seen.push(await call({ tool: 'query_web_search', arguments: { query: 'Release notes' } }))
        seen.push(await call({ tool: 'query_web_search', arguments: { query: ' ' } }))
        const send = (phase, text) => engine.onNotice('item/completed', { threadId: 't', item: { type: 'agentMessage', phase, text } })
        send('commentary', 'working')
        send('final_answer', 'Only public facts')
        engine.onNotice('turn/completed', { threadId: 't', turn: { id: 'turn', status: 'completed' } })
        return { turn: { id: 'turn' } }
      }
      throw new Error('unexpected method')
    },
  })
  const options = {
    sessionId: 'query', provider: 'local-codex-cli', model: 'demo', reasoningEffort: 'max',
    messages: [{ role: 'system', content: 'PRIVATE OWNER HISTORY' }],
  }
  const job = {
    active: () => true, cwd: '/empty', permission: 'read-only', question: 'What changed?', name: 'Test', instructions: 'Use public facts',
    schedules: as('one', 'What changed?'), publish: async msg => published.push(msg),
    search: async query => ({ sources: [{ title: query, url: 'https://example.org/updates' }] }),
  }
  const out = []
  for await (const chunk of streamGroupQueries({ spawnEngine: () => engine }, options, [job])) out.push(chunk)
  assert.deepEqual(calls.map(([name]) => name), ['config/read', 'thread/start', 'turn/start'])
  const start = calls[1][1]
  assert.deepEqual(start.environments, [])
  assert.equal(start.ephemeral, true)
  assert.equal(start.sandbox, 'read-only')
  assert.equal(start.approvalPolicy, 'never')
  assert.equal(start.config.web_search, 'live')
  assert.equal(start.config.features.shell_tool, false)
  assert.equal(start.config.features.plugins, false)
  assert.deepEqual(start.config.mcp_servers, { files: { enabled: false }, desk: { enabled: false } })
  assert.deepEqual(start.dynamicTools.map(tool => tool.name), ['query_list', 'query_web_search'])
  assert.equal(calls[2][1].effort, 'max')
  assert.equal(JSON.stringify(calls).includes('PRIVATE OWNER HISTORY'), false)
  assert.deepEqual(seen.map(answer => answer.success), [true, false, false, true, false])
  assert.equal(JSON.parse(seen[3].contentItems[0].text).sources[0].title, 'Release notes')
  await assert.rejects(engine.onRequest('item/commandExecution/requestApproval', { threadId: 't' }))
  assert.deepEqual(published, ['Only public facts'])
  assert.equal(out.at(-1).reason.kind, 'stop')
})

test('full-access query Bots inherit standard Codex network and command tools, without reusing a private thread', async () => {
  const engine = new CodexEngine('local-codex-cli', { groupQuery: true }, {})
  const calls = []
  engine.ensure = async () => ({
    async request(method, data) {
      calls.push([method, data])
      if (method === 'config/read') return { config: {} }
      return { thread: { id: 'g' }, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' }
    },
  })
  const job = { cwd: '/dedicated', permission: 'danger-full-access', name: 'Public', instructions: 'Look up public news.' }
  await queryThread(engine, { sessionId: 's', model: 'demo' }, job, AbortSignal.timeout(1000))
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'thread/start')
  const start = calls[0][1]
  assert.equal(start.sandbox, 'danger-full-access')
  assert.equal(start.environments, undefined)
  assert.equal(start.ephemeral, true)
  assert.deepEqual(start.config, { web_search: 'live' })
  assert.deepEqual(start.dynamicTools, [])
  await assert.rejects(queryThread(engine, { sessionId: 's' }, { ...job, permission: 'read-only' }), /not applied/)
})
