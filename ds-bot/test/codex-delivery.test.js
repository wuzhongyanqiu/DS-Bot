import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { makeAgent } from './harness-fixtures.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { install as installIndex } from '../src/host/chat-index.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { historyEntry } from '../src/host/parts.js'

const route = 'local-codex-cli'
const sample = '本轮只在隔离环境演练回复流程，检查同一消息的起始、完成和恢复通知，确认历史与聊天窗口均只显示一次。保留正常重复内容。'

function capture(engine = new CodexEngine(route, {}, {}), id = 'one', threadId = 'thread') {
  const thread = engine.threadFor(id)
  thread.threadId = threadId
  const events = []
  thread.push = event => events.push(event)
  const send = (method, item, turnId = 'turn') => engine.onNotice(method, { threadId, turnId, item })
  const complete = (text, itemId, turnId, extra) => send('item/completed', { type: 'agentMessage', id: itemId, text, ...extra }, turnId)
  const end = (turnId = 'turn') => engine.onNotice('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
  return { engine, thread, events, send, complete, end }
}

test('Codex publishes the completed text once across start snapshots, deltas and terminal replays', () => {
  const { engine, send, complete, end, events } = capture()
  const text = 'one\n\n```js\nlog(1)\nlog(1)\n```\n'
  send('item/started', { type: 'agentMessage', id: 'a', text: 'one' })
  for (const delta of ['one\n', '\n```js\n', 'log(1)\n', 'log(1)\n', '```\n']) {
    engine.onNotice('item/agentMessage/delta', { threadId: 'thread', turnId: 'turn', itemId: 'a', delta })
  }
  complete(text, 'a')
  complete(text, 'a', 'turn', { type: 'agent_message' })
  end()
  complete(text, 'a')
  end()
  assert.deepEqual(events, [{ type: 'text', text }, { type: 'done', reason: 'stop' }])
})

test('Codex keeps intentional repeats, empty-then-filled items and frames without a stable identity', () => {
  const { complete, events, engine } = capture()
  complete('', 'a')
  complete('yesyes', 'a')
  complete('yesyes', 'b')
  complete('yesyes', 'b', 'next')
  complete('ok')
  complete('ok')
  const other = capture(engine, 'two', 'other')
  other.complete('yesyes', 'b')
  assert.deepEqual(events.map(event => event.text), ['yesyes', 'yesyes', 'yesyes', 'ok', 'ok'])
  assert.deepEqual(other.events, [{ type: 'text', text: 'yesyes' }])
})

test('Codex keeps progress distinct from an answer and handles replay for both phases', () => {
  const { complete, events } = capture()
  for (const phase of ['commentary', 'final_answer']) {
    for (let repeat = 0; repeat < 2; repeat++) complete('ready', phase, 'turn', { phase })
  }
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['ready'])
  assert.deepEqual(events.filter(e => e.type === 'activity').map(e => e.text), ['▸ ready'])
})

test('Codex rejects stale notifications on reconnect without losing the new turn or a reused item id', () => {
  const first = capture()
  first.complete('previous', 'a')
  first.end()
  first.thread.dead = true
  const resumed = capture(first.engine)
  resumed.complete('previous', 'a')
  resumed.end()
  resumed.thread.turnId = 'new'
  resumed.complete('old tail', 'b')
  resumed.end()
  resumed.complete('next', 'a', 'new')
  resumed.end('new')
  assert.deepEqual(resumed.events, [{ type: 'text', text: 'next' }, { type: 'done', reason: 'stop' }])
})

test('Codex replays before turn completion stay suppressed across an idle close of the same thread', () => {
  const first = capture()
  first.complete('one', 'a')
  first.engine.forget('one')
  const resumed = capture(first.engine)
  resumed.complete('one', 'a')
  resumed.complete('two', 'b')
  assert.deepEqual(resumed.events.map(e => e.text), ['two'])
  first.engine.forget('one')
  const replacement = capture(first.engine, 'one', 'other-thread')
  replacement.complete('one', 'a')
  assert.deepEqual(replacement.events.map(e => e.text), ['one'])
})

test('private progress counts native calls and carries answered checks only on the next real input', async () => {
  const { engine, thread, send, end } = capture()
  const requests = []
  engine.peer = { request: async (method, params) => { requests.push([method, params]) } }
  thread.turnId = 'turn'
  assert.equal(engine.progress(thread), undefined)
  thread.privateChat = true
  const tool = { type: 'mcpToolCall', id: 't', tool: 'not for chat', arguments: 'not for chat' }
  send('item/started', tool, 'old')
  assert.equal(engine.progress(thread).toolSince, undefined)
  send('item/started', tool)
  const first = engine.progress(thread)
  assert.ok(Number.isFinite(first.toolSince))
  assert.ok(!JSON.stringify(first).includes('not for chat'))
  send('item/started', { type: 'commandExecution', id: 'c' })
  send('item/completed', tool)
  assert.ok(engine.progress(thread).toolSince)
  send('item/completed', { type: 'commandExecution', id: 'c' })
  const status = engine.progress(thread)
  assert.equal(status.toolSince, undefined)
  assert.ok(Number.isFinite(status.lastToolAt))
  status.remember('怎么样了？')
  assert.equal(requests.length, 0)
  await engine.steer(thread, 'new instruction')
  assert.equal(requests.length, 1)
  const [[method, params]] = requests
  assert.equal(method, 'turn/steer')
  assert.equal(params.threadId, thread.threadId)
  assert.match(params.input[0].text, /怎么样了？/)
  assert.equal(params.input[1].text, 'new instruction')
  await engine.steer(thread, 'another')
  assert.deepEqual(requests[1][1].input, [{ type: 'text', text: 'another' }])
  status.remember('还在吗')
  end()
  status.remember('stale')
  assert.equal(engine.progress(thread), undefined)
  assert.equal(requests.length, 2)
  engine.ensure = async () => engine.peer
  engine.peer.request = async (_, p) => {
    assert.equal(p.input.length, 2)
    assert.match(p.input[0].text, /还在吗/)
    assert.doesNotMatch(p.input[0].text, /stale|怎么样了/)
    assert.equal(p.input[1].text, 'next')
    return { turn: { id: 'next' } }
  }
  await engine.startTurn(thread, [{ type: 'text', text: 'next' }], {})
})

test('only identified completed private async answers qualify for immediate delivery', () => {
  const { events, thread, send, complete } = capture()
  thread.turnId = 'turn'
  const asyncReply = { delivery: 'async', phase: 'final_answer' }
  complete('group', 'a', 'turn', asyncReply)
  thread.privateChat = true
  send('item/started', { type: 'agentMessage', text: 'early', id: 'b', ...asyncReply })
  complete('note', 'b', 'turn', { ...asyncReply, phase: 'commentary' })
  complete('untracked', undefined, 'turn', asyncReply)
  complete('missing turn', 'd', null, asyncReply)
  complete('final', 'c')
  complete('early', 'b', 'turn', asyncReply)
  complete('early', 'b', 'turn', asyncReply)
  assert.deepEqual(events.filter(e => e.delivery === 'async').map(e => e.text), ['early'])
})

test('a cold resume cannot replay the previous turn into the next prompt', async () => {
  const engine = new CodexEngine(route, {}, {})
  const pushes = []
  engine.threadFor('one').push = e => pushes.push(e)
  const replay = (turnId, text) => {
    const item = { type: 'agentMessage', id: 'one', text }
    engine.onNotice('item/completed', { threadId: 'restore', turnId, item })
    engine.onNotice('turn/completed', { threadId: 'restore', turn: { id: turnId, status: 'completed' } })
  }
  engine.ensure = async () => ({
    async request(method) {
      if (method === 'thread/resume') {
        replay('old', 'stale')
        return { thread: { id: 'restore' } }
      }
      assert.equal(method, 'turn/start')
      // The old tail and a whole new turn arrive in the same stdout read,
      // before the start promise settles and identifies the current turn.
      replay('old', 'late replay')
      replay('new', 'current')
      return { turn: { id: 'new' } }
    },
  })
  const thread = await engine.open('one', { resumeId: 'restore', cwd: tmpdir() })
  assert.equal(thread.resumed, true)
  await engine.prompt(thread, [{ type: 'text', text: 'go' }], {})
  assert.equal(thread.turnId, undefined)
  assert.deepEqual(pushes, [{ type: 'text', text: 'current' }, { type: 'done', reason: 'stop' }])
})

test('a progress frame cannot consume a final answer or leak to a group query', () => {
  for (const groupQuery of [false, true]) {
    const { complete, events } = capture(new CodexEngine(route, { groupQuery }, {}))
    complete('progress', 'a', 'turn', { phase: 'commentary' })
    complete('answer', 'a', 'turn', { phase: 'final_answer' })
    complete('answer', 'a')
    assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['answer'])
    if (groupQuery) assert.equal(events.length, 1)
  }
})

test('a delayed old turn cannot emit a new message inside another active turn', () => {
  const { complete, events, thread } = capture()
  thread.turnId = 'live'
  complete('stale', 'id', 'old')
  complete('current', 'id', 'live')
  assert.deepEqual(events, [{ type: 'text', text: 'current' }])
})

test('an async Codex item reaches the DSH session and both private history reads once', t => checkHistory(t, 'replay-async-message'))

test('progress matching the final answer stays in activity, separate from private history', t => checkHistory(t, 'replay-progress-message'))

async function checkHistory(t, input) {
  const ctx = new Context()
  const home = await mkdtemp(join(tmpdir(), 'dsb-codex-history-'))
  const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
  const adapter = new LocalAgentAdapter({
    rt: { warn() {} }, customAgents: () => [], record: () => undefined, saveRecord() {},
    presetFor: () => 'workspace-write', toolsFor: () => [], cwdFor: async () => home, probeCwd: () => home,
    spawnEngine: (_, name, spec) => new CodexEngine(name, { ...spec, command: process.execPath, args: [fixture] }, { findExecutable: path => path }),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter([route], adapter)
  await mountAgentLoopTestHarness(ctx)
  const sessionId = SessionId('codex-delivery')
  const agent = await makeAgent(ctx, sessionId, { provider: route, model: 'default' })
  const idle = new Promise(resolve => {
    const off = ctx.on('agent/status', ({ agent: owner, status }) => {
      if (agent === owner && status === 'idle') { off(); resolve() }
    })
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: 'user' } }))
  await idle
  const events = agent.session.snapshotEvents()
  const answers = events.filter(event => event.type === 'assistant/message')
  assert.equal(answers.length, 1)
  const rt = {
    home, historyEntry, resolveAgent: async () => agent, partsOf: () => [{ sessionId, number: 1 }],
    clock: () => '00:00', warn: (_, err) => assert.fail(String(err)),
    ctx: {
      effect: fn => t.after(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
  }
  installIndex(rt)
  const lines = await rt.latestOwnChat(sessionId)
  const around = await rt.aroundOwnChat(sessionId, '#' + answers[0].seq)
  assert.equal(around.exact, true)
  assert.deepEqual(lines, around.lines)
  assert.equal(sample.length, 58)
  if (input === 'replay-progress-message') {
    const activity = answers[0].data.message.content.filter(block => block.type === 'reasoning')
    assert.deepEqual(activity.map(block => block.text), ['▸ ' + sample + '\n'])
  }
  assert.equal(historyEntry(answers[0], false).text, sample)
  assert.deepEqual(lines.filter(s => s.includes('You: ')).map(s => s.split('You: ')[1]), [sample])
}
