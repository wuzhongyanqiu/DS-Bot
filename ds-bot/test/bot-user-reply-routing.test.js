import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { REPLY_KIND, STEER_CUT } from '../src/host/constants.js'

const textBlock = content => [{ type: 'text', text: content }]
const assistantText = text => ({ message: { content: textBlock(text) } })
const textOf = content => content.map(block => block.text ?? '').join('\n')

const settled = async (check) => {
  for (let count = 0; count < 200 && !check(); count += 1) await delay(5)
}

// Two Main Bots: Bot A (Chief) and Bot B (Ocean), plus Bot C (Writer) in Bot B's sub-group "Ops".
function seedTeam() {
  return {
    version: 1,
    mainBotIds: ['a', 'b'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Ocean', role: 'Main', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Writer', role: 'Write', sessionId: 'c', createdAt: 3 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['b', 'c'],
        mode: 'admin',
        admin: 'b',
        named: true,
        sessions: { b: 'gb', c: 'gc' },
        log: [],
        seq: 0,
        seen: {},
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

async function start(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-routing-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedTeam()))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      const nextStep = []
      const nextTurn = []
      const push = (kind, list) => (message) => { calls.push([kind, message]); list.push(message) }
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        calls,
        status: 'idle',
        followup: push('followup', nextTurn),
        steer: push('steer', nextStep),
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep,
          nextTurn,
          remove(id) {
            for (const list of [nextStep, nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [] },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  let seq = 0
  const turns = new Map()
  const emit = (id, type, data) => {
    if (type === 'user/message') agentOf(id).session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agentOf(id).session.deriveMessages().push({ ...data.message, role: 'assistant' })
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const nextTurn = (id) => {
    const n = (turns.get(id) ?? 0) + 1
    turns.set(id, n)
    emit(id, 'turn/start', { turn: n })
    return n
  }
  const endTurn = (id, reply, reason = { kind: 'completed' }) => {
    if (reply !== undefined) emit(id, 'assistant/message', assistantText(reply))
    emit(id, 'turn/end', { turn: turns.get(id), reason })
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const stateJson = async () => {
    await call('set-prefs', {})
    return JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  }
  const inflightJson = () => {
    try { return JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8')) } catch { return { turns: {}, queued: {} } }
  }
  await tool('list_bots', {}, 'a')
  return { rt, agents, agentOf, emit, nextTurn, endTurn, tool, call, stateJson, inflightJson, home }
}

test('Scenario 1a: user message in a Bot-triggered private turn unmarks exchangeTurn, keeps user reply, and defers Bot A request', async (t) => {
  const { rt, agentOf, emit, nextTurn, endTurn, tool } = await start(t)

  // Bot A sends a request to Bot B.
  await tool('message_bot', { to: 'Ocean', message: '帮我核对一下状态' }, 'a')
  const [, reqFromA] = agentOf('b').calls[0]

  // Turn 1 starts on Bot A's request, then the real user messages Bot B in the same turn.
  const t1 = nextTurn('b')
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })
  assert.deepEqual(rt.state.exchangeTurns.b, [t1])

  emit('b', 'user/message', { content: textBlock('老板问：今天重点是什么？'), source: { kind: 'user' } })
  assert.deepEqual(rt.state.exchangeTurns.b ?? [], [])

  endTurn('b', '老板，今天重点有三项。')

  // Bot A must NOT receive the reply meant for the real user.
  await delay(25)
  assert.deepEqual(agentOf('a').calls, [])

  // Bot A's request is handed back to Bot B in its own deferred hidden turn.
  await settled(() => agentOf('b').calls.length === 2)
  const [kind, deferred] = agentOf('b').calls[1]
  assert.equal(kind, 'followup')
  assert.equal(deferred.source.deferred, true)
  assert.equal(deferred.source.exchangeId, reqFromA.source.exchangeId)
  assert.match(textOf(deferred.content), /帮我核对一下状态/)

  // Turn 2 answers Bot A privately in a hidden exchange turn.
  const t2 = nextTurn('b')
  emit('b', 'user/message', { content: deferred.content, source: deferred.source })
  assert.deepEqual(rt.state.exchangeTurns.b, [t2])
  endTurn('b', '状态正常，已核对。')

  await settled(() => agentOf('a').calls.length === 1)
  assert.equal(agentOf('a').calls[0][1].source.role, 'reply')
  assert.equal(agentOf('a').calls[0][1].source.replyTo, reqFromA.source.exchangeId)
  assert.equal(textOf(agentOf('a').calls[0][1].content), '[Reply from Ocean]\n状态正常，已核对。')
})

test('Scenario 1b: user steerCut on a Bot-triggered turn keeps Turn 2 visible to user and never routes user reply to Bot A', async (t) => {
  const { rt, agentOf, emit, nextTurn, endTurn, tool } = await start(t)

  await tool('message_bot', { to: 'Ocean', message: '查下服务日志' }, 'a')
  const [, reqFromA] = agentOf('b').calls[0]

  // Turn 1 starts on Bot A's request and is cut by a user steer during model phase.
  nextTurn('b')
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })
  emit('b', 'assistant/message', assistantText('先查一半'))
  rt.markSteerCut('b')
  endTurn('b', undefined, { kind: 'aborted', reason: { kind: 'hook', reason: STEER_CUT } })

  // Turn 2 opens via steer carry, then receives the real user's message.
  const t2 = nextTurn('b')
  emit('b', 'user/message', { content: textBlock('先给我一份中文总结'), source: { kind: 'user' } })
  assert.ok(!(rt.state.exchangeTurns.b ?? []).includes(t2))

  endTurn('b', '好的老板，这是给你的中文总结。')

  // Bot A must NOT receive the user's Chinese summary.
  await delay(25)
  assert.deepEqual(agentOf('a').calls, [])

  // Bot A's cut request is re-delivered for its own hidden turn.
  await settled(() => agentOf('b').calls.length === 2)
  const [, deferred] = agentOf('b').calls[1]
  assert.equal(deferred.source.deferred, true)
  assert.equal(deferred.source.exchangeId, reqFromA.source.exchangeId)
  assert.match(textOf(deferred.content), /查下服务日志/)

  const t3 = nextTurn('b')
  emit('b', 'user/message', { content: deferred.content, source: deferred.source })
  assert.ok((rt.state.exchangeTurns.b ?? []).includes(t3))
  endTurn('b', '日志已查完，无异常。')

  await settled(() => agentOf('a').calls.length === 1)
  assert.equal(textOf(agentOf('a').calls[0][1].content), '[Reply from Ocean]\n日志已查完，无异常。')
})

test('Scenario 1c: user message arriving in a sub-group report turn for Bot A does not route user reply to Bot A', async (t) => {
  const { rt, agentOf, emit, nextTurn, endTurn, tool } = await start(t)

  // Bot A asks Bot B -> Bot B delegates to Writer (c) under Bot A's work.
  await tool('message_bot', { to: 'Ocean', message: '让 Writer 复核稿子' }, 'a')
  const [, reqFromA] = agentOf('b').calls[0]
  nextTurn('b')
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })
  await tool('message_bot', { to: 'Writer', message: '请复核稿子' }, 'b')
  endTurn('b', '已转交 Writer。')

  // Writer answers Bot B -> delivery carries work = workA.
  const [, reqToC] = agentOf('c').calls[0]
  nextTurn('c')
  emit('c', 'user/message', { content: reqToC.content, source: reqToC.source })
  endTurn('c', '复核通过。')
  await settled(() => agentOf('b').calls.length === 2)
  const [, replyFromC] = agentOf('b').calls[1]
  assert.equal(replyFromC.source.work, reqFromA.source.exchangeId)

  // Bot B opens a turn on Writer's reply, and the real user interrupts in the same turn.
  const t2 = nextTurn('b')
  emit('b', 'user/message', { content: replyFromC.content, source: replyFromC.source })
  emit('b', 'user/message', { content: textBlock('老板：顺便告诉我今天天气'), source: { kind: 'user' } })
  assert.ok(!(rt.state.exchangeTurns.b ?? []).includes(t2))
  endTurn('b', '老板，今天晴。')

  // Bot A must NOT get "老板，今天晴。".
  await delay(25)
  assert.deepEqual(agentOf('a').calls, [])

  // Writer's reply for workA comes back in a deferred turn of its own.
  await settled(() => agentOf('b').calls.length === 3)
  const [, deferredReply] = agentOf('b').calls[2]
  assert.equal(deferredReply.source.deferred, true)
  assert.equal(deferredReply.source.work, reqFromA.source.exchangeId)

  nextTurn('b')
  emit('b', 'user/message', { content: deferredReply.content, source: deferredReply.source })
  endTurn('b', 'Writer 已复核通过。')

  await settled(() => agentOf('a').calls.length === 1)
  assert.match(textOf(agentOf('a').calls[0][1].content), /Writer 已复核通过/)
  assert.doesNotMatch(textOf(agentOf('a').calls[0][1].content), /今天晴/)
})

test('Scenario 2a: post_to_group(report_back: true) during a user turn with a joined Bot A request does NOT attach to Bot A', async (t) => {
  const { rt, agentOf, emit, nextTurn, endTurn, tool, stateJson } = await start(t)

  // Real user starts Turn 1 in Bot B's private chat.
  nextTurn('b')
  emit('b', 'user/message', { content: textBlock('让 Ops 群整理发给我的周报'), source: { kind: 'user' } })

  // Bot A sends a when:"now" message while Bot B is busy with its user -> enters entry.joined.
  await tool('message_bot', { to: 'Ocean', message: '同步一下你的状态', when: 'now' }, 'a')
  const [steerKind, reqFromA] = agentOf('b').calls[0]
  assert.equal(steerKind, 'steer')
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })

  // Bot B delegates the USER's task to its own sub-group Ops with report_back: true.
  const posted = await tool('post_to_group', { group: 'Ops', message: '@Writer 整理发给老板的周报', report_back: true }, 'b')
  assert.match(posted, /Posted in "Ops"/)
  assert.doesNotMatch(posted, /goes to Chief/)

  // Sub-group post must NOT have a `sub` work parented to Bot A!
  const [, roomPost] = agentOf('r1').calls[0]
  assert.equal(roomPost.source.sub, undefined)
  const saved = await stateJson()
  const attachedToA = Object.values(saved.works ?? {}).filter(w => w.parent === reqFromA.source.exchangeId)
  assert.deepEqual(attachedToA, [])

  // Turn 1 stays visible and does NOT report "waiting for group Ops ... for Chief".
  endTurn('b', '已安排 Ops 群整理周报，整理完我发你。')
  assert.deepEqual(rt.state.exchangeTurns.b ?? [], [])
  assert.doesNotMatch(await tool('list_bots', {}, 'a'), /waiting for group "Ops" to hand back work, for Chief/)

  // Bot A's joined request is deferred cleanly and NOT blocked on Ops.
  await settled(() => agentOf('b').calls.length === 2)
  const [, deferredA] = agentOf('b').calls[1]
  assert.equal(deferredA.source.exchangeId, reqFromA.source.exchangeId)
  nextTurn('b')
  emit('b', 'user/message', { content: deferredA.content, source: deferredA.source })
  endTurn('b', '我这边一切正常。')
  await settled(() => agentOf('a').calls.length === 1)
  assert.equal(textOf(agentOf('a').calls[0][1].content), '[Reply from Ocean]\n我这边一切正常。')
})

test('Scenario 2b: message_bot during a user turn with a joined Bot A request neither parents under Bot A nor blocks messaging Bot A', async (t) => {
  const { agentOf, emit, nextTurn, endTurn, tool, stateJson } = await start(t)

  nextTurn('b')
  emit('b', 'user/message', { content: textBlock('找 Writer 和 Chief 各确认一件事'), source: { kind: 'user' } })

  await tool('message_bot', { to: 'Ocean', message: '顺便问下进度', when: 'now' }, 'a')
  const [, reqFromA] = agentOf('b').calls[0]
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })

  const toWriter = await tool('message_bot', { to: 'Writer', message: '帮老板确认文档' }, 'b')
  assert.doesNotMatch(toWriter, /goes to Chief/)
  const toChief = await tool('message_bot', { to: 'Chief', message: '老板让我转告你一声' }, 'b')
  assert.match(toChief, /^Delivered to Chief/)

  const saved = await stateJson()
  const attachedToA = Object.values(saved.works ?? {}).filter(w => w.parent === reqFromA.source.exchangeId)
  assert.deepEqual(attachedToA, [])
  endTurn('b', '已分别通知 Writer 和 Chief。')
})

test('Scenario 2c: after user takes over a Bot A turn, post_to_group(report_back: true) does NOT attach to Bot A', async (t) => {
  const { agentOf, emit, nextTurn, endTurn, tool, stateJson } = await start(t)

  await tool('message_bot', { to: 'Ocean', message: '查一下接口状态' }, 'a')
  const [, reqFromA] = agentOf('b').calls[0]

  nextTurn('b')
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })
  emit('b', 'user/message', { content: textBlock('老板：先让 Ops 群出个方案给我'), source: { kind: 'user' } })

  const posted = await tool('post_to_group', { group: 'Ops', message: '@Writer 出个方案给老板', report_back: true }, 'b')
  assert.doesNotMatch(posted, /goes to Chief/)
  const saved = await stateJson()
  assert.deepEqual(Object.values(saved.works ?? {}).filter(w => w.parent === reqFromA.source.exchangeId), [])
  endTurn('b', '好的老板，已派给 Ops 群。')
})

test('Backward compatibility: pure Bot A turn delegating via post_to_group(report_back: true) still attaches to Bot A', async (t) => {
  const { rt, agentOf, emit, nextTurn, endTurn, tool, stateJson } = await start(t)

  await tool('message_bot', { to: 'Ocean', message: '让 Ops 群复核上线清单' }, 'a')
  const [, reqFromA] = agentOf('b').calls[0]

  const t1 = nextTurn('b')
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })
  assert.deepEqual(rt.state.exchangeTurns.b, [t1])

  const posted = await tool('post_to_group', { group: 'Ops', message: '@Writer 复核上线清单', report_back: true }, 'b')
  assert.match(posted, /your answer goes to Chief once all of it is back\.$/)
  const saved = await stateJson()
  const children = Object.values(saved.works ?? {}).filter(w => w.parent === reqFromA.source.exchangeId)
  assert.equal(children.length, 1)
  assert.equal(children[0].room, 'r1')
  endTurn('b', '已转派 Ops 群。')
  assert.match(await tool('list_bots', {}, 'a'), /waiting for group "Ops" to hand back work, for Chief/)
})

test('REPLY_KIND (question card answer) also protects user turn and clears inflight Bot trigger', async (t) => {
  const { rt, agentOf, emit, nextTurn, endTurn, tool, inflightJson } = await start(t)

  await tool('message_bot', { to: 'Ocean', message: '看下配置' }, 'a')
  const [, reqFromA] = agentOf('b').calls[0]

  const t1 = nextTurn('b')
  emit('b', 'user/message', { content: reqFromA.content, source: reqFromA.source })
  assert.deepEqual(rt.state.exchangeTurns.b, [t1])

  emit('b', 'user/message', { content: textBlock('选方案一'), source: { kind: REPLY_KIND } })
  assert.deepEqual(rt.state.exchangeTurns.b ?? [], [])
  await delay(20)
  assert.equal(inflightJson().turns?.b?.trigger, undefined)

  endTurn('b', '好的，按方案一执行。')
  await delay(25)
  assert.deepEqual(agentOf('a').calls, [])
  await settled(() => agentOf('b').calls.length === 2)
  assert.equal(agentOf('b').calls[1][1].source.deferred, true)
  assert.equal(agentOf('b').calls[1][1].source.exchangeId, reqFromA.source.exchangeId)
})
