import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const ask = async (adapter, messages, extra = {}) => {
  const stream = adapter.stream({ provider: 'local-agy-cli', sessionId: 'one', model: 'default', messages, signal: AbortSignal.timeout(1500), ...extra })
  let result
  for await (const chunk of stream) if (chunk.type === 'finish') result = chunk.reason.kind
  return result
}

function setup(t, record) {
  const prompts = []
  const engines = []
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    record: () => record,
    saveRecord: (_, value) => { record = value },
    presetFor: () => 'workspace-write',
    cwdFor: async () => process.cwd(),
    toolsFor: () => [],
    spawnEngine: (kind, route, spec) => {
      const Engine = kind === 'acp' ? AcpEngine : CodexEngine
      const engine = new Engine(route, spec, { findExecutable: path => path })
      engines.push(engine)
      engine.ensure = async () => ({
        async request(method, params) {
          switch (method) {
            case 'session/load':
            case 'thread/resume':
              if ((params.sessionId ?? params.threadId) === 'lost') throw new Error('no such session')
              return { sessionId: params.sessionId }
            case 'session/new': return { sessionId: 'new' }
            case 'thread/start': return { thread: { id: 'new' } }
            case 'session/prompt':
              prompts.push(params.prompt[0].text)
              return { stopReason: 'end_turn' }
            case 'turn/start':
              prompts.push(params.input[0].text)
              engine.onNotice('turn/completed', { threadId: 'new', turn: { status: 'completed' } })
              return { turn: { id: 'turn' } }
            default: throw new Error(method)
          }
        },
      })
      return engine
    },
  })
  t.after(() => adapter.dispose())
  return { adapter, prompts, engines }
}

for (const provider of ['local-agy-cli', 'local-codex-cli']) {
  test(provider + ' replays history when the CLI replaces a missing conversation', async t => {
    const { adapter, prompts } = setup(t, { route: provider, cliSessionId: 'lost', handedId: 'old' })
    const messages = [{ id: 'sys', role: 'system', content: [{ type: 'text', text: 'Team rules' }] }, user('old', 'first question'), user('new', 'second question')]
    assert.equal(await ask(adapter, messages, { provider }), 'stop')
    assert.match(prompts[0], /Team rules[\s\S]*first question[\s\S]*second question/)
    assert.equal(await ask(adapter, [...messages, user('more', 'third question')], { provider }), 'stop')
    assert.equal(prompts[1], 'third question')
  })
}

test('an idle CLI never waits for an event after an empty continuation', async t => {
  const { adapter, prompts } = setup(t)
  const history = [user('m', 'hello')]
  await ask(adapter, history)
  assert.equal(await ask(adapter, history), 'stop')
  assert.equal(prompts.length, 1)
})

test('a pre-cancelled request starts no process and leaves the user message unread', async t => {
  const { adapter, engines, prompts } = setup(t)
  const history = [user('m', 'hello')]
  assert.equal(await ask(adapter, history, { signal: AbortSignal.abort() }), 'aborted')
  assert.equal(engines.length, 0)
  assert.equal(await ask(adapter, history), 'stop')
  assert.equal(prompts.length, 1)
})

for (const [kind, Engine] of [['acp', AcpEngine], ['codex', CodexEngine]]) {
  test(kind + ' shares the completed handshake with concurrent callers', async t => {
    const fixture = fileURLToPath(new URL('./fixtures/fake-' + kind + '.mjs', import.meta.url))
    const engine = new Engine('cli', { name: 'fake', command: process.execPath, args: [fixture] }, { findExecutable: path => path })
    t.after(() => engine.close())
    const ready = []
    const first = engine.ensure().then(peer => { ready.push(1); return peer })
    const second = engine.ensure().then(peer => { ready.push(2); return peer })
    assert.equal(await first, await second)
    assert.deepEqual(ready, [1, 2])
  })
}

test('a Codex follow-up names its turn and a late completion cannot end the new turn', async () => {
  const engine = new CodexEngine('local-codex-cli', {}, {})
  const thread = engine.threadFor('chat')
  thread.threadId = 'thread'
  thread.turnId = 'new'
  const requests = []
  engine.peer = { request: async (method, params) => { requests.push({ method, params }) } }
  await engine.steer(thread, 'new direction')
  assert.equal(requests[0].params.expectedTurnId, 'new')
  engine.onNotice('turn/completed', { threadId: 'thread', turn: { id: 'old', status: 'failed' } })
  engine.onNotice('turn/completed', { threadId: 'thread', turn: { id: 'new', status: 'completed' } })
  assert.equal((await thread.next()).type, 'done')
  assert.equal(thread.turnId, undefined)
  await assert.rejects(engine.steer(thread, 'next'), /ended/)
})

test('an aborted open leaves the first message available for retry', async t => {
  const { adapter, prompts } = setup(t)
  const controller = new AbortController()
  adapter.deps.cwdFor = async () => { controller.abort(); return process.cwd() }
  const history = [user('m', 'try again')]
  assert.equal(await ask(adapter, history, { signal: controller.signal }), 'aborted')
  assert.deepEqual(prompts, [])
  assert.equal(await ask(adapter, history), 'stop')
  assert.match(prompts[0], /try again/)
})

test('a follow-up during ACP startup supersedes the cancelled prompt', async t => {
  const { adapter, prompts } = setup(t)
  const controller = new AbortController()
  const live = await adapter.liveFor({ provider: 'local-agy-cli', sessionId: 'one', model: 'default' })
  const open = live.engine.open.bind(live.engine)
  live.engine.open = async (...args) => {
    const session = await open(...args)
    controller.abort({ kind: 'hook', reason: 'ds-bot/steer' })
    return session
  }
  const first = user('old', 'superseded')
  assert.equal(await ask(adapter, [first], { signal: controller.signal }), 'aborted')
  assert.equal(await ask(adapter, [first, user('follow', 'new direction')]), 'stop')
  assert.equal(prompts.at(-1), 'new direction')
})

for (const provider of ['local-agy-cli', 'local-codex-cli']) {
  test(provider + ' preserves goals, trailing constraints and corrections across long tool history', async t => {
    const { adapter, prompts } = setup(t, { route: provider, cliSessionId: 'lost', handedId: 'old' })
    const tool = i => ({ id: 'log-' + i, toolCallId: 'local-' + i, role: 'tool', content: [{ type: 'text', text: 'output'.repeat(600) }] })
    const original = user('old', 'original goal ' + '甲'.repeat(3500) + ' original limit')
    const latest = 'newest ' + '乙'.repeat(2900) + ' final detail'
    const history = [original, user('change', 'new scope'), ...Array.from({ length: 40 }, (_, i) => tool(i)), user('last', latest)]
    assert.equal(await ask(adapter, history, { provider }), 'stop')
    assert.match(prompts[0], /context was omitted[\s\S]*original goal[\s\S]*original limit[\s\S]*new scope[\s\S]*local-39[\s\S]*newest/)
    assert.ok(prompts[0].endsWith(latest))
    assert.ok(prompts[0].length < 25 * 1024)
  })
}

test('explicit handoffs and the latest request stay verbatim in front of passive metadata', async t => {
  const provider = 'local-codex-cli'
  const { adapter, prompts } = setup(t, { route: provider, cliSessionId: 'lost', handedId: 'old' })
  const handoff = 'handoff ' + '甲'.repeat(4200) + ' pending'
  const newest = 'start ' + '乙'.repeat(2800) + ' end'
  const history = [
    { ...user('old', handoff), source: { kind: 'bot', handoff: true } },
    ...Array.from({ length: 30 }, (_, i) => user('i' + i, 'ordinary ' + i)),
    user('latest', newest), { ...user('time', 'time note'), source: { kind: 'time-context' } },
  ]
  assert.equal(await ask(adapter, history, { provider }), 'stop')
  assert.ok(prompts[0].includes(handoff))
  assert.ok(prompts[0].includes(newest))
  assert.ok(prompts[0].endsWith('time note'))
})
