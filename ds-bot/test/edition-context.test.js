import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEditions, editionQuestion } from '../src/host/im/edition-context.js'
import { createGroupQueries } from '../src/host/im/group-query.js'
import { streamGroupQueries } from '../src/host/local-agents/group-query.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'

const plan = { from: '2025-02-02', topics: ['公司与股票', '财讯', '民生', '楼市', '存贷', '链上'], retired: ['前沿', '文娱赛事'] }
const report = (day, order) => ({
  day, pages: 28, draft: 'hidden draft',
  sections: order.map((topic, i) => ({ topic, page: i * 3 + 2, title: 'Public heading', summary: 'Verified detail', sources: ['private link'] })),
})
const last = report('2025-02-01', [...plan.topics, ...plan.retired])
const current = report('2025-02-02', [...plan.topics].reverse())
const now = Date.parse('2025-02-02T14:00:00+08:00')
const question = '@群助手 07和08没有什么用，以后别发了'

async function fixture(t, issues = [last]) {
  const cwd = await mkdtemp(join(tmpdir(), 'test-query-report-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const path = join(cwd, '.wecom-daily.json')
  const audience = createHash('sha256').update(JSON.stringify(['wecom-edition-v1', 'channel', 'approved'])).digest('hex')
  const data = { version: 1, audience, issues, plan, ignored: 'private owner data' }
  await writeFile(path, JSON.stringify(data), { mode: 0o600 })
  const read = () => readEditions(cwd, 'channel', 'approved', now)
  return { cwd, path, data, read, index: await read() }
}

test('section feedback is resolved from confirmed issue order, including dates, pages and follow-ups', async t => {
  const { index } = await fixture(t)
  for (const text of [question, '以后不用发07、08', '取消０７／０８', '去掉第七栏和第八栏', '七和八以后不用发了']) {
    const c = editionQuestion(index, text, now)
    assert.equal(c.editorial, true)
    assert.deepEqual(c.matches, [{ number: '07', topic: '前沿' }, { number: '08', topic: '文娱赛事' }])
    assert.equal(c.selectedIssue.columns[6].page, 20)
    assert.deepEqual(c.plan, plan)
    assert.doesNotMatch(JSON.stringify(c), /hidden draft|private|audience|approved|channel/)
  }
  const next = (await fixture(t, [current, last])).index
  assert.equal(editionQuestion(next, '第1栏讲什么', now).matches[0].topic, '链上')
  assert.equal(editionQuestion(next, '昨天的第1栏', now).matches[0].topic, '公司与股票')
  assert.equal(editionQuestion(next, '2月1日第7栏不要了', now).matches[0].topic, '前沿')
  assert.equal(editionQuestion(next, '上期第8栏', now).matches[0].topic, '文娱赛事')
  const page = editionQuestion(next, '第 7 页', now)
  assert.deepEqual(page.requested, [])
  assert.deepEqual(page.pages, [7])
  assert.equal(page.matches[0].number, '02')
  assert.equal(editionQuestion(index, '今天第七栏', now).selectedIssue, null)
  assert.equal(editionQuestion(next, '1月29日第1栏', now).selectedIssue, null)
  assert.deepEqual(editionQuestion(next, question, now).matches, [])
  assert.equal(editionQuestion(undefined, question, now).selectedIssue, null)
  const follow = editionQuestion(next, '那这俩就不发了', now, { day: last.day, numbers: ['07', '08'] })
  assert.equal(follow.selectedIssue.day, last.day)
  assert.deepEqual(follow.matches.map(s => s.topic), plan.retired)
})

test('personal subscription IDs, times, stock codes and ordinary questions stay on their own route', async t => {
  const { index } = await fixture(t)
  for (const text of ['取消订阅 07acff08', '取消任务 07082025', '查看我的订阅', '每天7点订阅体育日报',
    '每天07:00和08:00发简报', '明早 7 点查天气', '以后 7 点和 8 点不要发了', '这只股票 300208 以后不要发了', 'Who won?']) {
    assert.ok(!editionQuestion(index, text, now)?.editorial, text)
  }
})

test('another group, an untrusted export or a symlink never supplies report context', async t => {
  const { cwd, path, data, read } = await fixture(t)
  assert.equal(await readEditions(cwd, 'channel', 'other', now), undefined)
  assert.equal(await readEditions(cwd, 'different', 'approved', now), undefined)
  assert.equal(await readEditions(cwd, 'channel', 'approved', now + 6 * 86_400_000), undefined)
  const broken = structuredClone(last)
  broken.sections[1].summary = 'https://example.test/private'
  for (const item of [{ ...data, issues: [broken] }, { ...data, issues: [last, last] },
    { ...data, issues: [last, current] }, { ...data, issues: [{ ...last, day: '2099-01-01' }] },
    { ...data, plan: { ...plan, retired: plan.topics } }, { ...data, extra: 'x'.repeat(65536) }]) {
    await writeFile(path, JSON.stringify(item))
    assert.equal(await read(), undefined)
  }
  await rm(path)
  await writeFile(join(cwd, 'other.json'), JSON.stringify(data))
  await symlink(join(cwd, 'other.json'), path)
  assert.equal(await read(), undefined)
})

test('a real mention hands Codex the public directory without any subscription tools or private transcripts', async t => {
  t.mock.method(Date, 'now', () => now)
  const { cwd } = await fixture(t)
  const owner = { id: 'bot', workDir: cwd, name: 'Book', private: true, permission: 'read-only', instructions: 'Public only.' }
  const conn = {
    id: 'channel', botId: owner.id, platform: 'wecom', enabled: true, groupQuery: { chatKey: 'approved', tasks: {} },
    chats: { approved: { kind: 'group', target: { botId: owner.id } } },
  }
  let request, delivered
  const rt = {
    chatOwners: new Map([['session', owner.id]]), botOf: () => owner, isMain: () => false, chatOf: () => 'session',
    engineOfBot: () => 'local-codex-cli', readOnly: () => undefined, ctx: {},
    sendUser(body) { request = body.requestId },
    scheduleEndpoint() { assert.fail('editorial feedback must not query schedules') },
  }
  const queries = createGroupQueries(rt, () => ({ channel: conn }), (_c, _chat, text) => { delivered = text }, s => s)
  async function mention(id, text) {
    await queries.receive(conn, { chat: { kind: 'group', key: 'approved' }, sender: { id }, mentioned: true }, text)
    queries.event({ id: 'session' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: request } } })
    return queries.take('session')[0]
  }
  const job = await mention('memberA', question)
  assert.equal(job.schedules, undefined)
  const engine = new CodexEngine('local-codex-cli', { groupQuery: true }, {})
  const calls = []
  engine.ensure = async () => ({
    async request(name, args) {
      calls.push([name, args])
      if (name === 'config/read') return { config: {} }
      if (name === 'thread/start') return { thread: { id: 'g' }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never' }
      if (name !== 'turn/start') throw new Error('unexpected RPC')
      engine.onNotice('item/completed', { threadId: 'g', item: { type: 'agentMessage', phase: 'final_answer', text: 'Acknowledged sections.' } })
      engine.onNotice('turn/completed', { threadId: 'g', turn: { id: 'turn', status: 'completed' } })
      return { turn: { id: 'turn' } }
    },
  })
  const opts = { sessionId: 'session', provider: 'local-codex-cli', model: 'mock', reasoningEffort: 'max' }
  const chunks = []
  for await (const value of streamGroupQueries({ spawnEngine: () => engine }, opts, [job])) chunks.push(value)
  assert.equal(delivered, 'Acknowledged sections.')
  assert.deepEqual(calls[1][1].dynamicTools, [])
  assert.match(calls[1][1].developerInstructions, /Never ask for a subscription code/)
  const body = JSON.parse(calls[2][1].input[0].text)
  assert.equal(calls[2][1].effort, 'max')
  assert.equal(body.source, 'group mention')
  assert.deepEqual(body.groupEdition.matches.map(s => s.topic), plan.retired)
  assert.doesNotMatch(JSON.stringify(body), /memberA|approved|channel|hidden draft|private/)
  assert.deepEqual((await mention('memberA', '这两个再解释一下')).groupEdition.matches.map(s => s.topic), plan.retired)
  const other = await mention('memberB', '这两个再解释一下')
  assert.equal(other.previous, undefined)
  assert.equal(other.groupEdition.matches, undefined)
  assert.equal(other.groupEdition.latest.columns[6].topic, '前沿')
  assert.equal(other.groupEdition.latest.columns[6].summary, undefined)
  assert.deepEqual((await mention('memberA', '取消订阅 07abce08')).schedules.tools.map(q => q.name).filter(k => k === 'query_cancel'), ['query_cancel'])
})

test('internal editorial room sessions ignore profile tools, private history and the external transport', async () => {
  const calls = []
  const engine = new CodexEngine('local-codex-cli', { groupQuery: true }, {})
  engine.ensure = async () => ({
    async request(method, args) {
      calls.push([method, args])
      if (method === 'config/read') return { config: { mcp_servers: { inbox: { enabled: true } } } }
      if (method === 'thread/start') return { thread: { id: 'desk' }, approvalPolicy: 'never', sandbox: { type: 'readOnly' } }
      if (method !== 'turn/start') throw new Error('unexpected RPC')
      engine.onNotice('item/completed', { threadId: 'desk', item: { type: 'agentMessage', phase: 'final_answer', text: 'Internal review' } })
      engine.onNotice('turn/completed', { threadId: 'desk', turn: { id: 'done', status: 'completed' } })
      return { turn: { id: 'done' } }
    },
  })
  const job = {
    deskRole: 'reader', question: 'Discuss this', discussion: [{ speaker: 'user', text: 'Discuss this' }],
    name: 'Reviewer', instructions: 'Report only', permission: 'danger-full-access', cwd: '/empty', active: () => true,
    publish() { assert.fail('internal content cannot be forwarded') },
    search() { assert.fail('no public search') },
    schedules: { tools: [{ name: 'query_cancel' }] }, directory: () => ({ plan }),
  }
  const options = {
    provider: 'local-codex-cli', model: 'mock', reasoningEffort: 'max', sessionId: 'desk',
    messages: [{ role: 'user', content: 'secret from another session' }],
  }
  const chunks = []
  for await (const chunk of streamGroupQueries({ spawnEngine: () => engine }, options, [job])) chunks.push(chunk)
  const start = calls[1][1]
  assert.equal(start.sandbox, 'read-only')
  assert.equal(start.ephemeral, true)
  assert.deepEqual(start.environments, [])
  assert.equal(start.config.mcp_servers.inbox.enabled, false)
  assert.equal(start.config.features.shell_tool, false)
  assert.equal(start.config.web_search, 'disabled')
  assert.deepEqual(start.dynamicTools, [])
  assert.doesNotMatch(JSON.stringify(calls), /secret from another session/)
  const body = JSON.parse(calls[2][1].input[0].text)
  assert.equal(body.source, 'internal editorial room')
  assert.deepEqual(body.discussion, job.discussion)
  assert.deepEqual(body.groupEdition.plan, plan)
  assert.equal(calls[2][1].effort, 'max')
  assert.equal(chunks.find(c => c.type === 'text-delta').text, 'Internal review')
})
