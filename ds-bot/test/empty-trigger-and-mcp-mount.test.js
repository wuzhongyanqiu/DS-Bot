import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

const AGY_FIXTURE = fileURLToPath(new URL('./fixtures/fake-agy-mcp.mjs', import.meta.url))
const PLAIN_ACP_FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

const user = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })
const system = (id, text) => ({ id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const toolResult = (id, callId, text, isError = false) => ({ id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId } })

async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

function makeAgyAdapter(t, { initialState = {}, records = {}, fixture = AGY_FIXTURE, mcpMountGraceMs = 150 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-agy-repro-'))
  const statePath = join(dir, 'state.json')
  writeFileSync(statePath, JSON.stringify({ prompts: [], events: [], ...initialState }))
  const spawned = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => {
      const args = fixture === AGY_FIXTURE ? [fixture, '--state', statePath] : [fixture]
      const engine = new AcpEngine(route, { ...spec, command: process.execPath, args, mcpMountGraceMs }, { findExecutable: path => path })
      spawned.push(engine)
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } } }],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const readFixtureState = () => JSON.parse(readFileSync(statePath, 'utf8'))
  const options = (sessionId, messages, extra = {}) => ({
    provider: 'local-agy-cli',
    model: 'default',
    sessionId,
    messages,
    tools: [{ name: 'message_bot' }],
    signal: AbortSignal.timeout(30_000),
    ...extra,
  })
  return { adapter, options, records, spawned, readFixtureState }
}

// =============================================================================
// Issue 1: Blank / metadata-only user message triggers
// =============================================================================

test('Issue 1a: time-context on a suspended MCP tool step must NOT trigger a phantom metadata-only ACP prompt', async (t) => {
  const { adapter, options, readFixtureState } = makeAgyAdapter(t)
  const m1 = user('m1', 'please call-dsbot now')
  const step1 = await collect(adapter.stream(options('s1', [m1])))
  assert.equal(step1.finish.kind, 'tool-calls')
  assert.equal(step1.calls.length, 1)

  // Step 2 returns the tool result PLUS DSH's 10-minute time-context metadata.
  const clockMsg = user('m-clock', 'Time sampled while preparing turn 1, step 2: 2026-12-13T19:30:01+08:00[Asia/Shanghai]', { kind: 'time-context' })
  const step2 = await collect(adapter.stream(options('s1', [
    m1,
    toolResult('m2', step1.calls[0].id, 'Chief received'),
    clockMsg,
  ])))
  assert.equal(step2.finish.kind, 'stop')
  assert.match(step2.text, /dsbot ok: Chief received/)

  // Only ONE prompt should have been sent to agy; no phantom second prompt with just time-context.
  const state = readFixtureState()
  assert.equal(state.prompts.length, 1, `unexpected extra prompts: ${JSON.stringify(state.prompts)}`)

  // On the next real user message, the parked time-context folds cleanly into that prompt.
  const m3 = user('m3', 'real follow-up')
  const step3 = await collect(adapter.stream(options('s1', [
    m1,
    toolResult('m2', step1.calls[0].id, 'Chief received'),
    clockMsg,
    m3,
  ])))
  assert.equal(step3.finish.kind, 'stop')
  const stateAfter = readFixtureState()
  assert.equal(stateAfter.prompts.length, 2)
  assert.match(stateAfter.prompts[1].text, /19:30:01/)
  assert.match(stateAfter.prompts[1].text, /real follow-up/)
})

test('Issue 1b: runtime-context, ds-bot-time-context, and snapshot messages alone must NOT start an idle CLI prompt', async (t) => {
  const { adapter, options, readFixtureState } = makeAgyAdapter(t)
  const m1 = user('m1', 'hello')
  await collect(adapter.stream(options('s1', [m1])))
  assert.equal(readFixtureState().prompts.length, 1)

  const ctxMsgs = [
    user('m-rt', 'Current runtime context. cwd=/tmp', { kind: 'runtime-context' }),
    user('m-clk', 'Time sampled while preparing turn 2, step 1: 2026-12-13T19:40:03+08:00', { kind: 'time-context' }),
    user('m-dsb', 'Current time: 2026-12-13 19:40:03', { kind: 'ds-bot-time-context', form: 'snapshot' }),
    user('m-mem', '[Memory updated]', { kind: 'ds-bot-memory-update', form: 'snapshot' }),
  ]
  const idleStep = await collect(adapter.stream(options('s1', [m1, ...ctxMsgs])))
  assert.equal(idleStep.finish.kind, 'stop')
  assert.equal(readFixtureState().prompts.length, 1, 'metadata-only delta must not send a CLI prompt')

  // Fresh session with ONLY system + metadata also must not start a CLI prompt.
  const freshStep = await collect(adapter.stream(options('s-fresh', [
    system('sys', 'You are a Bot.'),
    user('m-only-time', 'Time sampled while preparing turn 1, step 1: 2026-12-13T19:40:03+08:00', { kind: 'time-context' }),
  ])))
  assert.equal(freshStep.finish.kind, 'stop')
  assert.equal(readFixtureState().prompts.length, 1, 'metadata-only fresh session must not send a CLI prompt')
})

test('Issue 1c: time-context arriving while a bridged call waits for user reply must NOT resolve the pending call', async (t) => {
  const { adapter, options, readFixtureState } = makeAgyAdapter(t)
  const m1 = user('m1', 'call-dsbot')
  const step1 = await collect(adapter.stream(options('s1', [m1])))
  assert.equal(step1.finish.kind, 'tool-calls')

  // Simulate an open bridged call (like ask_user) whose tool already concluded the turn,
  // and a time-context snapshot arrives before the real user message.
  const clockMsg = user('m-clock', 'Time sampled while preparing turn 2, step 1: 2026-12-13T19:40:03+08:00', { kind: 'time-context' })
  const userReply = user('m-ans', 'option A')
  const step2 = await collect(adapter.stream(options('s1', [m1, clockMsg, userReply])))
  assert.equal(step2.finish.kind, 'stop')
  // The bridged call must have been resolved with the user's answer, NOT the clock text!
  assert.match(step2.text, /dsbot ok: option A/)
  assert.doesNotMatch(step2.text, /Time sampled/)
  assert.equal(readFixtureState().prompts.length, 1)
})

test('Issue 1d: invisible zero-width user text alone must NOT trigger a CLI prompt', async (t) => {
  const { adapter, options, readFixtureState } = makeAgyAdapter(t)
  const m1 = user('m1', 'hello')
  await collect(adapter.stream(options('s1', [m1])))
  const blank = await collect(adapter.stream(options('s1', [m1, user('m2', ' \u200b\u200c\ufeff ')])))
  assert.equal(blank.finish.kind, 'stop')
  assert.equal(readFixtureState().prompts.length, 1)
})

test('Issue 1e: IM inbound (WeCom/external channels), channel.sendUser, and group turns drop empty & zero-width-only messages', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-empty-im-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: { r1: { id: 'r1', name: 'Ops', members: ['a'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    im: {
      connections: {
        im_1: {
          id: 'im_1',
          platform: 'wecom',
          botId: 'a',
          enabled: true,
          settings: { botId: 'wc-1' },
          secrets: {},
          paired: [{ id: 'u1', name: 'Alice', at: 1 }],
          requests: [],
          chats: { u1: { kind: 'direct', title: 'Alice', at: 1 } },
          createdAt: 1,
        },
      },
    },
    revision: 0,
  }))
  const prompts = []
  const sent = []
  let handlers
  const fakeWecomAdapter = {
    id: 'wecom',
    async check() { return { account: { id: 'wc-1', name: 'wc-1' } } },
    connect(_fields, _env, h) {
      handlers = h
      h.onStatus({ state: 'ready', account: { id: 'wc-1', name: 'wc-1' } })
      return {
        send: async (chat, body) => { sent.push({ chat, ...body }); return { messageId: String(sent.length) } },
        stop: () => {},
      }
    },
  }
  const origWecom = adapters.wecom
  adapters.wecom = fakeWecomAdapter
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (req) => { prompts.push(req); return { ok: true } },
      resolveAgent: async id => ({ agent: { id, session: { id }, followup() {}, cancel() {}, inbox: { nextStep: [], nextTurn: [], remove: () => false }, async whenIdle() {} } }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    adapters.wecom = origWecom
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  for (let i = 0; i < 40 && !handlers; i += 1) await delay(10)
  assert.ok(handlers, 'wecom adapter connected')

  // 1) Paired user sends zero-width-only text (e.g. WeCom invisible payload) -> must NOT prompt!
  await handlers.onMessage({ chat: { key: 'u1', kind: 'direct', title: '' }, sender: { id: 'u1', name: 'Alice' }, text: '\u200b\u200c\ufeff ', images: [], files: [], mentioned: false, messageId: 'm1' })
  // 2) Unpaired user sends completely empty callback -> must NOT create pairing request or send reply!
  await handlers.onMessage({ chat: { key: 'u2', kind: 'direct', title: '' }, sender: { id: 'u2', name: 'Stranger' }, text: '   \u200b', images: [], files: [], mentioned: false, messageId: 'm2' })
  // 3) Paired user sends empty callback in an unbound group -> must NOT register chat or send unbound reply!
  await handlers.onMessage({ chat: { key: 'g-unbound', kind: 'group', title: '' }, sender: { id: 'u1', name: 'Alice' }, text: '', images: [], files: [], mentioned: true, messageId: 'm3' })
  await delay(30)
  assert.equal(prompts.length, 0, 'empty/zero-width IM callbacks must not trigger prompts')
  assert.equal(sent.length, 0, 'empty/zero-width IM callbacks must not emit unbound/pairing replies')
  assert.equal(rt.state.im.connections.im_1.requests.length, 0)
  assert.equal(rt.state.im.connections.im_1.chats['g-unbound'], undefined)

  // 4) Direct rt.sendUser with empty or zero-width-only text blocks must NOT prompt!
  await rt.sendUser({ sessionId: 'a', content: [] })
  await rt.sendUser({ sessionId: 'a', content: [{ type: 'text', text: ' \u200b\u2060 ' }] })
  assert.equal(prompts.length, 0, 'rt.sendUser must ignore blank/invisible-only content')

  // 5) Real text and image-only messages still pass through normally.
  await handlers.onMessage({ chat: { key: 'u1', kind: 'direct', title: '' }, sender: { id: 'u1', name: 'Alice' }, text: '你好', images: [], files: [], mentioned: false, messageId: 'm4' })
  await handlers.onMessage({ chat: { key: 'u1', kind: 'direct', title: '' }, sender: { id: 'u1', name: 'Alice' }, text: '', images: [{ mediaType: 'image/jpeg', data: 'AA==' }], files: [], mentioned: false, messageId: 'm5' })
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts[0].content, [{ type: 'text', text: '你好' }])
  assert.deepEqual(prompts[1].content, [{ type: 'image', mediaType: 'image/jpeg', data: 'AA==' }])

  // 6) Blank user message event on a group session must NOT enqueue a phantom room turn,
  // while a normal user message still enqueues cleanly.
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'r1' }, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '\u200b  ' }], source: { kind: 'user' } } })
  }
  assert.deepEqual(rt.roomInbox.get('r1') ?? [], [])
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'r1' }, { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '正经群消息' }], source: { kind: 'user' } } })
  }
  assert.equal((rt.roomInbox.get('r1') ?? []).length, 1)
  assert.equal(rt.roomInbox.get('r1')[0].text, '正经群消息')
})

// =============================================================================
// Issue 2: Restart AGY dsbot MCP silent unmount detection & self-healing recovery
// =============================================================================

test('Issue 2a: agy session/load silently dropping dsbot MCP once is detected, respawned, and mounted on retry', async (t) => {
  const records = { s1: { route: 'local-agy-cli', cliSessionId: 'saved-conv-1', handedId: 'm0' } }
  const { adapter, options, readFixtureState } = makeAgyAdapter(t, {
    records,
    initialState: { loadMountDrops: 1 },
  })
  const m0 = user('m0', 'before restart')
  const m1 = user('m1', 'call-dsbot')
  const step1 = await collect(adapter.stream(options('s1', [m0, m1])))
  assert.equal(step1.finish.kind, 'tool-calls', `expected dsbot tool call, got text="${step1.text}"`)
  assert.equal(step1.calls[0].name, 'message_bot')

  const step2 = await collect(adapter.stream(options('s1', [m0, m1, toolResult('m2', step1.calls[0].id, 'mounted ok')])))
  assert.equal(step2.finish.kind, 'stop')
  assert.match(step2.text, /dsbot ok: mounted ok/)
  assert.equal(records.s1.cliSessionId, 'saved-conv-1', 'kept resumed conversation id after clean retry')

  const st = readFixtureState()
  assert.equal(st.events.length, 2)
  assert.equal(st.events[0].mounted, false)
  assert.equal(st.events[1].mounted, true)
  assert.notEqual(st.events[0].pid, st.events[1].pid, 'respawned a fresh agy process')
})

test('Issue 2b: agy session/load persistently skipping dsbot falls back to session/new with context replay and mounted dsbot', async (t) => {
  const records = { s1: { route: 'local-agy-cli', cliSessionId: 'stale-conv-2', handedId: 'm0' } }
  const { adapter, options, readFixtureState } = makeAgyAdapter(t, {
    records,
    initialState: { alwaysDropLoad: true },
  })
  const m0 = user('m0', 'earlier context before restart')
  const m1 = user('m1', 'call-dsbot')
  const step1 = await collect(adapter.stream(options('s1', [m0, m1])))
  assert.equal(step1.finish.kind, 'tool-calls', `expected fallback session/new to mount dsbot, got text="${step1.text}"`)

  const step2 = await collect(adapter.stream(options('s1', [m0, m1, toolResult('m2', step1.calls[0].id, 'fallback ok')])))
  assert.equal(step2.finish.kind, 'stop')
  assert.match(step2.text, /dsbot ok: fallback ok/)
  assert.notEqual(records.s1.cliSessionId, 'stale-conv-2', 'switched to a new agy session')

  const st = readFixtureState()
  assert.equal(st.events.at(-1).kind, 'new')
  assert.equal(st.events.at(-1).mounted, true)
  assert.match(st.prompts[0].text, /earlier context before restart/, 'adapter replayed prior context after session/new fallback')
})

test('Issue 2c: agy session/new dropping dsbot once on cold start respawns and mounts cleanly', async (t) => {
  const { adapter, options, readFixtureState } = makeAgyAdapter(t, {
    initialState: { newMountDrops: 1 },
  })
  const step1 = await collect(adapter.stream(options('s1', [user('m1', 'call-dsbot')])))
  assert.equal(step1.finish.kind, 'tool-calls')
  const st = readFixtureState()
  assert.equal(st.events.length, 2)
  assert.equal(st.events[0].mounted, false)
  assert.equal(st.events[1].mounted, true)
})

test('Issue 2d: persistent dsbot mount failure fails explicitly and tears down broken live session instead of caching it', async (t) => {
  const { adapter, options } = makeAgyAdapter(t, {
    initialState: { alwaysDropAll: true },
    mcpMountGraceMs: 60,
  })
  await assert.rejects(
    () => collect(adapter.stream(options('s1', [user('m1', 'call-dsbot')]))),
    error => error?.code === 'LOCAL_AGENT_MCP_UNMOUNTED' && /dsbot MCP/i.test(error.message),
  )
  assert.equal(adapter.live.has('s1'), false, 'must not leave a dsbot-less agy session cached in adapter.live')
})

test('Issue 2e: delayed async MCP mount within grace window succeeds without unnecessary respawn', async (t) => {
  const records = { s1: { route: 'local-agy-cli', cliSessionId: 'async-conv-3', handedId: 'm0' } }
  const { adapter, options, readFixtureState } = makeAgyAdapter(t, {
    records,
    initialState: { mountDelayMs: 60 },
    mcpMountGraceMs: 800,
  })
  const step1 = await collect(adapter.stream(options('s1', [user('m0', 'old'), user('m1', 'call-dsbot')])))
  assert.equal(step1.finish.kind, 'tool-calls')
  const st = readFixtureState()
  assert.equal(st.events.length, 1, 'waited for delayed mount instead of respawning')
})

test('Backward compatibility: LoopbackMcp waitForMount resolves immediately after tools/list and non-Antigravity ACP stays untouched', async (t) => {
  const mcp = new LoopbackMcp(() => [{ name: 'list_bots', description: 'list', parameters: { type: 'object', properties: {} } }], async () => ({ text: 'ok' }))
  await mcp.listen()
  t.after(() => mcp.close())
  assert.equal(typeof mcp.waitForMount, 'function')
  const waiting = mcp.waitForMount(0, 1_000)
  const resp = await fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  assert.equal(resp.status, 200)
  assert.equal(await waiting, true)
  assert.equal(mcp.mountCount, 1)

  // Plain fake-acp (non-Antigravity) still opens without eager mount enforcement.
  const { adapter, options } = makeAgyAdapter(t, { fixture: PLAIN_ACP_FIXTURE })
  const res = await collect(adapter.stream(options('s-plain', [user('m1', 'hello')])))
  assert.equal(res.finish.kind, 'stop')
  assert.match(res.text, /ok:/)
})
