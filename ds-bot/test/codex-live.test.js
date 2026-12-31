import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { makeAgent } from './harness-fixtures.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { output } from '../src/host/tools.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { install as installSteer } from '../src/host/steer.js'

const input = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const route = 'local-codex-cli'
async function until(check) {
  for (let n = 0; n < 500; n++) {
    if (check()) return
    await delay(5)
  }
  assert.fail('timed out waiting for Codex or DSH')
}

async function setup(t, { start, steer, tool } = {}) {
  const ctx = new Context()
  const id = SessionId('private')
  const rt = {
    ctx, warn() {}, chatOwners: new Map([[id, 'bot']]), groupOwners: new Map(),
    live: new Map([[id, { turn: 1 }]]), isMain: () => false,
    markSteerCut: () => assert.fail('unexpected cut'),
  }
  const engine = new CodexEngine(route, {}, {})
  const calls = []
  const pushes = []
  let serial = 0
  const notice = (method, data) => engine.onNotice(method, { threadId: 'test', turnId: 'id-' + serial, ...data })
  const finish = () => notice('turn/completed', { turn: { id: 'id-' + serial, status: 'completed' } })
  const text = (value) => {
    const item = { type: 'agentMessage', id: value, text: value, phase: 'final_answer', delivery: 'async' }
    notice('item/started', { item })
    notice('item/completed', { item })
  }
  engine.peer = { request: async (method, params) => {
    const call = { method, input: params.input?.map(block => block.text).join(''), expected: params.expectedTurnId }
    calls.push(call)
    if (method === 'thread/start') return { thread: { id: 'test' } }
    if (method === 'turn/start') {
      serial++
      await start?.(serial)
      return { turn: { id: 'id-' + serial } }
    }
    if (method === 'turn/steer') {
      await steer?.({ finish, text })
      return { turnId: params.expectedTurnId }
    }
    return {}
  } }
  const adapter = new LocalAgentAdapter({
    rt, customAgents: () => [], record: () => undefined, saveRecord() {},
    presetFor: () => 'workspace-write', privateChat: () => true, toolsFor: () => tool ? [tool] : [],
    cwdFor: async () => tmpdir(), probeCwd: tmpdir, spawnEngine: () => engine,
  })
  rt.wakeCodexStep = key => adapter.wakeCodexStep(key) || key === id
  rt.endCodexStep = key => adapter.endCodexStep(key)
  t.after(async () => { await adapter.dispose(); await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  installSteer(rt)
  ctx.on('agent/assistant-stream', ({ frame }) => { pushes.push(JSON.stringify(frame)) })
  ctx.llm.registerAdapter([route], adapter)
  await mountAgentLoopTestHarness(ctx)
  if (tool) ctx.tools.register(tool)
  const agent = await makeAgent(ctx, id, { provider: route, model: 'default' })
  const of = method => calls.filter(call => call.method === method)
  const events = type => agent.session.snapshotEvents().filter(e => e.type === type)
  agent.followup(input('original'))
  await until(() => of('turn/start').length === 1)
  return { agent, of, events, finish, text, pushes, rt, adapter }
}

test('four private steers reach the same live Codex turn, with answers streamed before completion', async t => {
  const { agent, of, events, finish, text, pushes, rt } = await setup(t)
  const posted = []
  rt.publishCodexReply = (sessionId, index, body) => posted.push([sessionId, index, body])
  const followups = ['one', 'two', 'three', 'four'].map(input)
  for (const [i, message] of followups.entries()) {
    agent.steer(message)
    await until(() => of('turn/steer').length === i + 1)
    assert.ok(of('turn/steer')[i].input.endsWith(message.content[0].text))
    assert.equal(of('turn/steer')[i].expected, 'id-1')
    text('answer-' + i)
    await until(() => pushes.some(frame => frame.includes('answer-' + i)))
    await until(() => posted.length === i + 1)
    assert.deepEqual(posted[i], ['private', 0, 'answer-' + i])
    assert.equal(events('turn/end').length, 0)
  }
  text('original-complete')
  finish()
  await until(() => agent.status === 'idle')
  assert.equal(of('turn/interrupt').length, 0)
  assert.equal(of('turn/start').length, 1)
  assert.equal(events('turn/end').length, 1)
  assert.deepEqual(events('user/message').filter(e => e.data.source.kind === 'user').slice(1).map(e => e.data.id), followups.map(m => m.id))
  const replies = events('assistant/message').flatMap(e => e.data.message.content).filter(b => b.type === 'text')
  assert.equal(replies.map(b => b.text).join(''), 'answer-0answer-1answer-2answer-3original-complete')
})

test('a steer arriving before the start reply waits for its exact turn id', async t => {
  const ready = Promise.withResolvers()
  const { agent, of, finish } = await setup(t, { start: () => ready.promise })
  agent.steer(input('early'))
  await delay(25)
  assert.equal(of('turn/steer').length, 0)
  ready.resolve()
  await until(() => of('turn/steer').length === 1)
  assert.equal(of('turn/steer')[0].expected, 'id-1')
  finish()
  await until(() => agent.status === 'idle')
})

for (const race of [false, true]) {
  test('rejected steer is delivered once after the original work, completion race=' + race, async t => {
    const { agent, of, finish, events } = await setup(t, { steer: async work => {
      if (race) work.finish()
      await delay(20)
      throw Object.assign(new Error('not available'), { code: -32600 })
    } })
    agent.steer(input('retry-me'))
    await until(() => of('turn/steer').length === 1)
    if (!race) { await delay(45); finish() }
    await until(() => of('turn/start').length === 2)
    assert.match(of('turn/start')[1].input, /retry-me/)
    finish()
    await until(() => agent.status === 'idle')
    assert.equal(of('turn/interrupt').length, 0)
    assert.equal(events('turn/end')[0].data.reason.kind, 'completed')
  })
}

test('withdrawal and explicit queue stay out of steer, Stop cancels without replay', async t => {
  const { agent, of } = await setup(t)
  const msg = input('withdraw')
  agent.steer(msg)
  agent.inbox.remove(msg.id)
  agent.followup(input('queued'))
  await delay(30)
  assert.equal(of('turn/steer').length, 0)
  agent.cancel({ kind: 'hook', reason: 'stop' })
  await until(() => agent.status === 'idle')
  assert.equal(of('turn/interrupt').length, 1)
  assert.equal(of('turn/start').length, 1)
})

test('a completed turn beating a positive steer reply cannot start another generation', async t => {
  const { agent, of, events } = await setup(t, { steer: async work => {
    work.text('answer')
    work.finish()
    await delay(30)
  } })
  agent.steer(input('correct the current task'))
  await until(() => agent.status === 'idle')
  assert.equal(of('turn/steer').length, 1)
  assert.equal(of('turn/start').length, 1)
  assert.equal(events('assistant/message').flatMap(e => e.data.message.content).filter(b => b.text === 'answer').length, 1)
})

test('a missing acknowledgement cannot replay a change after the original turn completes', async t => {
  const { agent, of, finish, rt } = await setup(t, { steer: async () => { throw new Error('turn/steer timed out') } })
  const reports = []
  rt.codexSteerResult = (...args) => reports.push(args)
  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'write one change' }], source: { kind: 'user', rpcId: 'request' } }))
  await until(() => reports.length > 0)
  assert.deepEqual(reports, [['private', 'request', false]])
  finish()
  await until(() => agent.status === 'idle')
  assert.equal(of('turn/start').length, 1)
  assert.equal(of('turn/steer').length, 1)
})

test('user Stop interrupts during a bridged call, settles once and ignores old notices after resuming', async t => {
  const held = Promise.withResolvers()
  const started = Promise.withResolvers()
  let runs = 0
  const tool = {
    name: 'pause_here', description: 'Hold a call', parameters: { type: 'object', properties: {} }, output,
    async execute() { runs++; started.resolve(); await held.promise; return 'late-result' },
  }
  const { agent, of, adapter, events, finish, text } = await setup(t, { tool })
  const { mcp, engine } = adapter.live.get('private')
  const response = fetch(mcp.url, {
    method: 'POST', headers: { authorization: 'Bearer ' + mcp.token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool.name, arguments: {} } }),
  }).then(r => r.text())
  try {
    await started.promise
    agent.cancel({ kind: 'user' })
    await until(() => of('turn/interrupt').length === 1)
    assert.equal(events('tool/result').length, 0)
    const wire = await response
    assert.equal(wire.match(/"isError":true/g)?.length, 1)
  } finally { held.resolve() }
  await until(() => agent.status === 'idle')
  agent.followup(input('new work'))
  await until(() => of('turn/start').length === 2)
  engine.onNotice('turn/completed', { threadId: 'test', turn: { id: 'id-1', status: 'interrupted' } })
  text('new result')
  finish()
  await until(() => agent.status === 'idle')
  assert.equal(runs, 1)
  assert.equal(of('turn/interrupt').length, 1)
  assert.equal(of('turn/start').length, 2)
  assert.equal(events('assistant/message').flatMap(e => e.data.message.content).filter(b => b.text === 'new result').length, 1)
})

test('private text reaches Codex during execute and cannot answer or repeat the call', async t => {
  const release = Promise.withResolvers()
  const running = Promise.withResolvers()
  const tool = {
    name: 'held_tool', description: 'Hold one call', parameters: { type: 'object', properties: {} }, output,
    async execute() { running.resolve(); await release.promise; return 'real-result' },
  }
  const { agent, of, events, finish, text, rt, adapter } = await setup(t, { tool })
  const loop = adapter.live.get('private').mcp
  const response = fetch(loop.url, {
    method: 'POST', headers: { authorization: 'Bearer ' + loop.token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: {} } }),
  }).then(r => r.text())
  try {
    await running.promise
    for (let i = 1; i <= 4; i++) {
      agent.steer(input('during-' + i))
      await until(() => of('turn/steer').length === i)
      assert.ok(of('turn/steer')[i - 1].input.endsWith('during-' + i))
    }
    assert.equal(events('tool/result').length, 0)
    await until(() => adapter.live.get('private').receivedAt)
    assert.equal(rt.steerPreview('private'), undefined)
    text('reply')
    await until(() => rt.steerPreview('private') === 'reply')
  } finally {
    release.resolve()
  }
  assert.match(await response, /real-result/)
  text('original-done')
  finish()
  await until(() => agent.status === 'idle')
  assert.equal(events('tool/result').length, 1)
  assert.equal(of('turn/steer').length, 4)
  assert.equal(of('turn/start').length, 1)
  assert.equal(rt.steerPreview('private'), undefined)
  assert.deepEqual(events('assistant/message').flatMap(e => e.data.message.content).filter(b => b.type === 'text').map(b => b.text), ['reply', 'original-done'])
})

test('a paired WeCom follow-up arrives during execute, then commits once at the real history position', async t => {
  const { createReviews } = await import('../src/host/im/reviews.js')
  const release = Promise.withResolvers()
  const running = Promise.withResolvers()
  const tool = {
    name: 'held_reply', description: 'Hold a reply', parameters: { type: 'object', properties: {} }, output,
    async execute() { running.resolve(); await release.promise; return 'real-result' },
  }
  const { agent, of, events, finish, text, rt, adapter } = await setup(t, { tool })
  const conn = { id: 'c', platform: 'wecom', chats: { one: { kind: 'direct' } } }
  const target = { botId: 'bot' }
  const chat = { kind: 'direct', key: 'one' }
  const sent = []
  const requests = []
  Object.assign(rt, {
    state: { exchangeTurns: {} }, readOnly: () => undefined, chatOf: () => 'private',
    workDirOf: () => tmpdir(), inData: () => true, botOf: () => ({ name: 'Bot' }), redactSecrets: value => value,
    sendUser: async request => { requests.push(request) },
  })
  const reviews = createReviews(rt, {
    connection: () => conn, resolveTarget: () => target, language: () => 'zh',
    paired: () => true, soleDirect: () => true,
    enqueue: async (_, key, job) => {
      assert.equal(key, 'one')
      const content = job.prepared ? await job.prepared : job
      if (content && job.valid()) { sent.push(content.text); job.after?.() }
    },
  })
  rt.publishCodexReply = reviews.publishAsync
  rt.bindCodexReply = reviews.bindAsync
  rt.codexSteerResult = reviews.steerResult
  const admit = async text => {
    await reviews.start(conn, { chat, sender: { id: 'one' }, text }, target, [{ type: 'text', text }])
    return { kind: 'user', rpcId: requests.at(-1).requestId }
  }
  const owner = await admit('original')
  reviews.event({ id: 'private' }, { type: 'user/message', data: { source: owner } })
  rt.ctx.on('session/event', (session, event) => {
    const posted = reviews.event(session, event)
    if (event.type !== 'assistant/message') return
    let i = 0
    for (const block of event.data.message.content) {
      if (block.type === 'text' && block.text.trim() && posted?.[i++] !== block.text) reviews.answer(session.id, block.text, event.seq)
    }
  })
  const loop = adapter.live.get('private').mcp
  const response = fetch(loop.url, {
    method: 'POST', headers: { authorization: 'Bearer ' + loop.token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: {} } }),
  }).then(r => r.text())
  try {
    await running.promise
    const source = await admit('quick question')
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'quick question' }], source }))
    await until(() => of('turn/steer').length === 1)
    text('quick answer')
    await until(() => sent.length === 1)
    assert.deepEqual(sent, ['quick answer'])
    assert.equal(events('tool/result').length, 0)
  } finally { release.resolve() }
  assert.match(await response, /real-result/)
  text('finished')
  finish()
  await until(() => agent.status === 'idle')
  await until(() => sent.length >= 2)
  assert.deepEqual(sent, ['quick answer', 'finished'])
  assert.deepEqual(events('assistant/message').flatMap(e => e.data.message.content).filter(b => b.type === 'text').map(b => b.text), sent)
  assert.equal(of('turn/start').length, 1)
})
