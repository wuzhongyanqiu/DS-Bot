import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { adapters } from '../src/host/im/platforms/index.js'

// A platform adapter that records sends/edits and lets the test feed inbound
// messages, actions and statuses. `fail` makes send throw once per call queued.
const fakeAdapter = ({ buttons = true } = {}) => {
  const sent = []
  const edited = []
  const fails = []
  const adapter = {
    id: 'fake',
    sent,
    edited,
    handlers: null,
    async check(fields) {
      if (fields.token === 'bad-token') throw new Error('platform refused the token')
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    connect(fields, env, handlers) {
      adapter.handlers = handlers
      adapter.env = env
      adapter.connects = (adapter.connects ?? 0) + 1
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
      return {
        send: async (chat, body) => {
          sent.push({ chat, ...body })
          if (adapter.sendGate) await adapter.sendGate
          const next = fails.shift()
          if (next !== undefined) throw next
          return { messageId: sent.length }
        },
        sendImage: async (chat, file) => { sent.push({ chat, image: file.name }) },
        sendFile: async (chat, file) => { sent.push({ chat, file: file.name }) },
        edit: async (chat, messageId, body) => { edited.push({ chat, messageId, ...body }) },
        typing: async () => {},
        stop: () => { adapter.stopped = (adapter.stopped ?? 0) + 1 },
      }
    },
  }
  adapter.fails = fails
  adapter.buttons = buttons
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start({ platform = 'telegram', adapter, seed, services } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed ?? TEAM()))
  const ctx = fakeContext({ services })
  const prompts = []
  const agents = new Map()
  const agentOf = id => {
    if (!agents.has(id)) agents.set(id, {
      id,
      session: { id, requestHeader: () => undefined },
      followup() { this.followed = (this.followed ?? 0) + 1 },
      cancel() { this.cancelled = true },
      inbox: { nextStep: [], nextTurn: [], remove: () => false },
      async whenIdle() {},
    })
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => { prompts.push(request); return { ok: true } },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
  })
  const fake = adapter ?? fakeAdapter()
  const real = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home })
  const emitEvent = (sessionId, type, data, seq) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, seq, time: Date.now() })
    }
  }
  const fireApprovals = (request, next) => Promise.all((ctx.listeners.get('approval/request') ?? [])
    .map(listener => listener(request, next)))
  const stop = async () => {
    adapters[platform] = real
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  const flush = async () => { await delay(10) }
  return { ctx, rt, home, fake, prompts, agents, agentOf, emitEvent, fireApprovals, stop, flush, platform }
}

const FIELDS = { telegram: { token: 'tok-1234' }, dingtalk: { clientId: 'cli-1', clientSecret: 'sec-1234' },
  wecom: { botId: 'fixture-bot', secret: 'fixture-secret' } }
const add = (s, fields = FIELDS[s.platform]) => s.rt.imEndpoint('im-add', { platform: s.platform, botId: 'a', fields })
const dm = (s, senderId, text, extra = {}) => s.fake.handlers.onMessage({
  chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId }, sender: { id: senderId, name: `User ${senderId}` }, text, ...extra,
})
const gm = (s, senderId, text, { mentioned = true, chat = { key: 'g1', kind: 'group', title: 'Group One' }, ...extra } = {}) => s.fake.handlers.onMessage({
  chat, sender: { id: senderId, name: `User ${senderId}` }, text, mentioned, ...extra,
})

test('a WeCom query group pairs the approved chat, not a personal sender, and never fans out private items', async (t) => {
  const seed = TEAM()
  seed.rooms = {}
  Object.assign(seed.bots.b, { model: 'local-codex-cli/fake', private: true, permission: 'read-only', workDir: '/fake/query' })
  const searchUrls = []
  const web = {
    async fetch({ url }) {
      searchUrls.push(url)
      const content = readFileSync(new URL('./fixtures/bing.html', import.meta.url), 'utf8')
      return { url, statusCode: 200, body: { kind: 'html', content }, truncated: false }
    },
  }
  const s = await start({ platform: 'wecom', seed, services: { web } })
  t.after(s.stop)
  const api = s.rt.imEndpoint
  const { id } = await api('im-add', { platform: 'wecom', botId: 'b', fields: FIELDS.wecom })
  const armed = await api('im-update', { id, groupQuery: true })
  assert.equal(armed.groupQuery, true)
  await dm(s, 'owner', 'direct')
  await gm(s, 'owner', 'ordinary chat', { mentioned: false })
  assert.equal(s.fake.sent.length, 0)
  await gm(s, 'owner', 'pair')
  const conn = s.rt.state.im.connections[id]
  assert.equal(conn.requests.length, 1)
  const pair = { id, senderId: 'owner', allow: true, groupQuery: true, chatKey: 'g1', title: 'Team' }
  await assert.rejects(api('im-pair', { ...pair, chatKey: 'g2' }), /matching/)
  await assert.rejects(api('im-pair', { ...pair, groupQuery: false }), /matching/)
  await api('im-pair', pair)
  assert.equal(conn.paired.length, 0)
  assert.equal(conn.requests.length, 0)
  assert.deepEqual(conn.chats.g1.target, { botId: 'b' })
  await assert.rejects(api('im-update', { id, botId: 'a' }), /retargeted/)
  await assert.rejects(api('im-chat', { id, chatKey: 'g1', target: { botId: 'a' } }), /retargeted/)
  await assert.rejects(s.rt.updateBot('b', { permission: 'danger-full-access' }, 'a'), /owner/)
  await assert.rejects(s.rt.updateBot('b', { private: false }), /private/)
  await assert.rejects(api('im-add', { platform: 'wecom', botId: 'b', fields: FIELDS.wecom }), /reserved/)
  s.fake.sent.length = 0
  await dm(s, 'owner', 'ignored')
  await gm(s, 'other', 'ignored', { chat: { key: 'elsewhere', kind: 'group' } })
  await gm(s, 'owner', 'also ignored', { mentioned: false })
  s.emitEvent('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'private desktop answer' }] } })
  assert.equal(s.fake.sent.length, 0)
  assert.equal(s.prompts.length, 0)
  await gm(s, 'member2', 'Find public updates')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'b')
  assert.equal(s.prompts[0].mode, 'queue')
  assert.equal(s.rt.groupQueries.take('a'), undefined)
  s.emitEvent('b', 'user/message', { source: { kind: 'user', rpcId: 'im:wecom:query:invented' } })
  assert.deepEqual(s.rt.groupQueries.take('b'), [])
  const request = { source: { kind: 'user', rpcId: s.prompts[0].requestId } }
  s.emitEvent('b', 'user/message', request)
  const [job] = s.rt.groupQueries.take('b')
  assert.equal(job.question, 'Find public updates')
  assert.deepEqual(job.schedules.tools.map(t => t.name), ['query_list'])
  const results = await job.search('changelog', AbortSignal.timeout(1000))
  assert.ok(searchUrls.some(url => new URL(url).searchParams.get('q') === 'changelog'))
  assert.ok(results.sources.length > 0 && results.sources.length <= 8)
  assert.match(results.sources[0].url, /^https:\/\//)
  await job.publish('public answer')
  assert.deepEqual(s.fake.sent.map(item => [item.chat.key, item.text]), [['g1', 'public answer']])
  s.emitEvent('b', 'user/message', request)
  assert.deepEqual(s.rt.groupQueries.take('b'), [])
  const ref = 'aaaabbbb-cccc-dddd-eeee-aaaaaaaabbbb'
  const scheduled = { source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "WeCom public query ' + ref + '"' }] }
  s.emitEvent('b', 'user/message', scheduled)
  assert.deepEqual(s.rt.groupQueries.take('b'), [])
  conn.groupQuery.tasks[ref] = { topic: 'Official announcements' }
  s.emitEvent('b', 'user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nWeCom public query ' + ref }] })
  assert.deepEqual(s.rt.groupQueries.take('b'), [])
  s.emitEvent('b', 'user/message', scheduled)
  const [due] = s.rt.groupQueries.take('b')
  assert.equal(due.question, 'Official announcements')
  assert.equal(due.schedules, undefined)
  assert.equal(typeof due.search, 'function')
  await api('im-update', { id, enabled: false })
  assert.equal(job.active(), false)
  await due.publish('ignored after disconnect')
  assert.equal(s.fake.sent.length, 1)
})

test('an existing private user or a main Bot cannot be repurposed as a group query connection', async (t) => {
  const s = await start({ platform: 'wecom' })
  t.after(s.stop)
  const { id } = await add(s)
  await assert.rejects(s.rt.imEndpoint('im-update', { id, groupQuery: true }), /dedicated/)
  await dm(s, 'existing', 'hello')
  await s.rt.imEndpoint('im-pair', { id, senderId: 'existing', allow: true })
  assert.equal(s.rt.state.im.connections[id].paired.length, 1)
})

test('WeCom ASR uses only the selected prepared host-local provider', async (t) => {
  let location = 'host-local'
  let phase = 'ready'
  const calls = []
  const speechToText = {
    snapshot: () => ({ selection: { providerId: 'local' },
      providers: [{ id: 'local', location, preparation: { phase } }] }),
    resolve: request => { calls.push(request); return request },
    transcribe: async (spec, signal) => {
      assert.ok(signal instanceof AbortSignal)
      assert.equal(spec.providerId, 'local')
      return { text: 'local transcript' }
    },
  }
  const s = await start({ platform: 'wecom', services: { speechToText } })
  t.after(s.stop)
  await add(s)
  const audio = Buffer.from('fixture voice')
  assert.equal(await s.fake.env.transcribeVoice(audio), 'local transcript')
  assert.deepEqual(calls, [{ audio, providerId: 'local' }])
  location = 'remote'
  assert.equal(await s.fake.env.transcribeVoice(audio), undefined)
  location = 'host-local'
  phase = 'unprepared'
  assert.equal(await s.fake.env.transcribeVoice(audio), undefined)
  assert.equal(calls.length, 1)
})

test('two concurrent syncs start exactly one adapter', async (t) => {
  const s = await start()
  t.after(s.stop)
  await add(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  s.fake.connects = 0
  s.rt.state.im.connections[conn.id].enabled = false
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.stopped, 1)
  s.rt.state.im.connections[conn.id].enabled = true
  await Promise.all([s.rt.save(), s.rt.save()])
  await s.flush()
  assert.equal(s.fake.connects, 1)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('im-update applies only the fields it is given and keeps the rest', async (t) => {
  const s = await start({ platform: 'feishu', adapter: fakeAdapter() })
  t.after(s.stop)
  const conn = await add(s, { domain: 'lark', appId: 'app-1', appSecret: 'sec-1' })
  const one = s.rt.state.im.connections[conn.id]
  assert.deepEqual(one.settings, { domain: 'lark', appId: 'app-1' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { appSecret: 'sec-2' } })
  assert.deepEqual(s.rt.state.im.connections[conn.id].settings, { domain: 'lark', appId: 'app-1' }, 'untouched fields keep their values')
  const view = s.rt.imView().connections.find(entry => entry.id === conn.id)
  assert.deepEqual(view.settings, { domain: 'lark', appId: 'app-1' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { domain: 'feishu' } })
  assert.equal(s.rt.state.im.connections[conn.id].settings.domain, 'feishu')
  assert.equal(s.rt.state.im.connections[conn.id].settings.appId, 'app-1')
})

test('unpaired DM asks once, allow pairs it, next message prompts the Bot', async (t) => {
  const s = await start()
  t.after(s.stop)
  await add(s)
  const [one] = Object.values(s.rt.state.im.connections)
  await dm(s, 'u1', 'hello')
  assert.equal(one.requests.length, 1)
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /connection request/)
  assert.equal(s.prompts.length, 0)
  await dm(s, 'u1', 'hello again')
  assert.equal(one.requests.length, 1)
  assert.equal(s.fake.sent.length, 1)
  await s.rt.imEndpoint('im-pair', { id: one.id, senderId: 'u1', allow: true })
  assert.equal(one.paired.length, 1)
  assert.match(s.fake.sent.at(-1).text, /talk to Chief/)
  await dm(s, 'u1', 'do a thing')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'a')
  assert.equal(s.prompts[0].mode, 'queue')
  assert.match(s.prompts[0].requestId, /^im:telegram:/)
  assert.deepEqual(s.prompts[0].content, [{ type: 'text', text: 'do a thing' }])
  s.emitEvent('a', 'turn/start', { turn: 1 })
  await dm(s, 'u1', 'change direction')
  assert.equal(s.prompts.length, 2)
  assert.equal(s.prompts[1].mode, 'steer')
  assert.match(s.prompts[1].requestId, /^im:telegram:/)
  assert.notEqual(s.prompts[1].requestId, s.prompts[0].requestId)
})

test('unbound group mention replies unbound and records the chat; binding routes mentions', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'User u1', at: 1 })
  await s.rt.save()
  await gm(s, 'u1', 'hi all', { mentioned: false })
  assert.equal(s.fake.sent.length, 0)
  assert.equal(s.prompts.length, 0)
  await gm(s, 'u1', '@fakebot hello group')
  assert.equal(s.rt.state.im.connections[conn.id].chats.g1?.kind, 'group')
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /not bound/)
  assert.equal(s.prompts.length, 0)
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  // The adapter strips its own mention before the core sees the text.
  s.emitEvent('r1', 'turn/start', { turn: 1 })
  await gm(s, 'u1', 'hello group')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'r1')
  assert.equal(s.prompts[0].mode, 'queue')
  assert.deepEqual(s.prompts[0].content, [{ type: 'text', text: 'hello group' }])
})

test('an internal editorial room cannot be bound, receive an IM prompt or forward its lines through an old binding', async t => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  const room = s.rt.roomOf('r1')
  room.editionDesk = { editor: 'a', reader: 'b' }
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats.g1 = { kind: 'group', title: 'G', at: 1 }
  await s.rt.save()
  await assert.rejects(s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: room.id } }), /ordinary group/)
  one.chats.g1.target = { roomId: room.id }
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'internal only' })
  await s.flush()
  assert.equal(s.fake.sent.length, 0)
  await gm(s, 'u1', 'Read the internal room')
  assert.equal(s.prompts.length, 0)
  assert.equal(s.fake.sent.some(answer => answer.text.includes('internal only')), false)
})

test('outbound: assistant text and member lines go out; hidden turns, user and system lines do not', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'visible reply' }] } })
  assert.equal(s.fake.sent.length, 1)
  assert.equal(s.fake.sent[0].text, 'visible reply')
  s.rt.state.exchangeTurns.a = [7]
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'hidden' }] }, turn: 7 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'user typed' }] })
  assert.equal(s.fake.sent.length, 1)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'member spoke' })
  s.rt.logRoom(room, { who: 'User', text: 'user spoke' })
  s.rt.logRoom(room, { who: 'DS Bot', kind: 'notice', reason: 'x', text: 'nope' })
  await s.flush()
  assert.equal(s.fake.sent.length, 2)
  assert.equal(s.fake.sent[1].text, '**Writer**: member spoke')
  assert.equal(s.fake.sent[1].chat.key, 'g1')
})

test('IM user messages are tagged by seq for the current part; a part that is no longer current drops out', async (t) => {
  const s = await start()
  t.after(s.stop)
  const fire = (sessionId, seq, rpcId) => {
    for (const listener of s.ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type: 'user/message', seq, data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'x' }] }, time: Date.now() })
    }
  }
  fire('a', 5, 'im:telegram:1')
  fire('a', 6, 'web-request')
  fire('a', 7, 'im:feishu:2')
  assert.deepEqual(s.rt.imViaView(), { a: { 5: 'telegram', 7: 'feishu' } })
  s.rt.chatOwners.delete('a')
  assert.deepEqual(s.rt.imViaView(), {})
})

test('question card: buttons answer it, a stranger press is ignored, settled elsewhere edits the card', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  s.rt.state.questions.a = { id: 'q1', question: 'Which?', options: [{ label: 'yes' }, { label: 'no' }] }
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.find(entry => entry.buttons !== undefined)
  assert.ok(card, 'question card with buttons')
  assert.match(card.text, /Which\?/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u2', kind: 'direct', title: 'U2' }, sender: { id: 'u9', name: 'stranger' }, data: 'q:q1:0', messageId: card.messageId ?? 1 })
  assert.ok(s.rt.state.questions.a !== undefined, 'unpaired press does not answer')
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:1', messageId: card.messageId ?? 1 })
  assert.ok(s.rt.state.questions.a === undefined, 'paired press answers')
  assert.equal(s.agents.get('a')?.followed, 1)
  await s.flush()
  assert.equal(s.fake.edited.length, 1)
  // Answered on the computer: the question leaves the state, the card edits shut.
  s.rt.state.questions.a = { id: 'q2', question: 'Again?', options: [{ label: 'x' }] }
  await s.rt.save()
  await s.flush()
  delete s.rt.state.questions.a
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.edited.length, 2)
})

test('a settled card leaves the runtime file once its source is gone; an open one stays', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  await s.flush()
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  s.rt.state.questions.a = { id: 'q2', question: 'Still open', options: [{ label: 'x' }] }
  await s.rt.save()
  await s.flush()
  await delay(600)
  const runtime = JSON.parse((await import('node:fs')).readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8'))
  assert.ok(runtime.cards['q:q1'] === undefined, 'settled and edited card is dropped')
  assert.ok(runtime.cards['q:q2'] !== undefined, 'open card stays')
})

test('numbered reply answers the newest open card on a no-button platform', async (t) => {
  const s = await start({ platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.equal(card.buttons, undefined)
  await dm(s, 'u1', '2')
  assert.ok(s.rt.state.questions.a === undefined)
  assert.equal(s.agents.get('a')?.followed, 1)
})

test('a bare number answers the newest card, which can be an approval after a question', async (t) => {
  const s = await start({ platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  await s.flush()
  await dm(s, 'u1', '2')
  assert.equal((await racing)[0], 'rejected', 'the newer approval card takes the number')
  assert.ok(s.rt.state.questions.a !== undefined, 'the older question stays open')
})

test('an out-of-range or stale-card number goes to the Bot as a normal message', async (t) => {
  const s = await start({ platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  await s.flush()
  s.prompts.length = 0
  await dm(s, 'u1', '9')
  assert.ok(s.rt.state.questions.a !== undefined, 'out of range answers nothing')
  assert.equal(s.prompts.length, 1, 'the number reaches the Bot as a message')
  // Answered on the computer: the card is stale; a later number is a message too.
  delete s.rt.state.questions.a
  await s.rt.save()
  await s.flush()
  s.prompts.length = 0
  await dm(s, 'u1', '1')
  assert.equal(s.prompts.length, 1, 'the stale-card number reaches the Bot')
  assert.ok(!s.fake.sent.some(entry => /already answered/.test(entry.text ?? '')), 'no stale reply for a bare number')
})

test('own-chat approval races DSH: IM allow resolves and withdraws the card; late press gets the stale text', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  const original = new AbortController()
  let seenSignal
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: original.signal },
    () => { seenSignal = undefined; return new Promise(() => {}) },
  )
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.match(card.text, /bash/)
  assert.ok(card.buttons.some(button => button.data.endsWith(':allow')))
  const approvalId = card.buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: 1 })
  assert.equal((await racing)[0], 'allowed-once')
  await s.flush()
  assert.equal(s.fake.edited.length, 1)
  // A press after the card settled gets the stale text, not a second answer.
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: 1 })
  assert.match(s.fake.sent.at(-1).text, /already answered/)
  void seenSignal
})

test('an approval button answers its own card, not the newest one in the chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  const hang = () => new Promise(() => {})
  const first = s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'first', signal: new AbortController().signal }, hang)
  await s.flush()
  const firstId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  let secondOutcome
  void s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'second', signal: new AbortController().signal }, hang)
    .then(([outcome]) => { secondOutcome = outcome })
  await s.flush()
  const secondId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  assert.notEqual(firstId, secondId)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${firstId}:allow`, messageId: 1 })
  assert.equal((await first)[0], 'allowed-once', 'the pressed card is the one answered')
  await s.flush()
  assert.equal(secondOutcome, undefined, 'the newer card stays open')
  assert.ok(s.rt.approvalsView().some(entry => entry.id === secondId))
})

test('a button for a card this chat was never sent gets the stale text and answers nothing', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  let outcome
  void s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: new AbortController().signal }, () => new Promise(() => {}))
    .then(([value]) => { outcome = value })
  await s.flush()
  const approvalId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u2', kind: 'direct', title: 'U2' }, sender: { id: 'u2', name: 'U2' }, data: `a:${approvalId}:allow`, messageId: 1 })
  await s.flush()
  assert.equal(outcome, undefined, 'another chat cannot answer this card')
  assert.match(s.fake.sent.at(-1).text, /already answered/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'a:no-such-card:allow', messageId: 1 })
  await s.flush()
  assert.equal(outcome, undefined, 'an unknown id answers nothing')
})

test('a question button answers its own question even when a newer one has the same option', async (t) => {
  // Bot a asks from its current chat and from an earlier part: both cards reach dm-u1.
  const seed = TEAM()
  seed.bots.a.segments = [{ sessionId: 'a-old' }]
  const s = await start({ seed })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'First?', options: [{ label: 'yes' }, { label: 'no' }] }
  s.rt.state.questions['a-old'] = { id: 'q2', question: 'Second?', options: [{ label: 'yes' }, { label: 'no' }] }
  await s.rt.save()
  await s.flush()
  const cards = s.fake.sent
  assert.ok(cards.some(entry => entry.buttons?.[0]?.data.startsWith('q:q1:')), 'the first card reached the chat')
  assert.ok(cards.some(entry => entry.buttons?.[0]?.data.startsWith('q:q2:')), 'the newer card reached the same chat')
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  assert.ok(s.rt.state.questions.a === undefined, 'the pressed question is answered')
  assert.ok(s.rt.state.questions['a-old'] !== undefined, 'the newer question stays open')
})

test('DSH answering first settles the race; the original signal aborting cancels', async (t) => {
  const s = await start()
  t.after(s.stop)
  const request = { agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: new AbortController().signal }
  const [outcome] = await s.fireApprovals(request, () => Promise.resolve('allowed-once'))
  assert.equal(outcome, 'allowed-once')
  const control = new AbortController()
  const pending = s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: control.signal }, () => new Promise(() => {}))
  control.abort()
  assert.equal((await pending)[0], 'cancelled')
})

test('a pending secret request sends text without buttons', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  s.rt.state.secretRequests = { a: [{ id: 's1', name: 'MY_KEY', purpose: 'for tests', status: 'pending', askedAt: 1 }] }
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.match(card.text, /MY_KEY/)
  assert.equal(card.buttons, undefined)
})

test('a read-only host runs no adapter; becoming writable starts it', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  assert.ok(s.fake.handlers !== null)
  const realReadOnly = s.rt.readOnly
  s.rt.readOnly = () => 'held elsewhere'
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  assert.equal(s.fake.stopped, 1)
  s.rt.readOnly = realReadOnly
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  assert.ok(s.fake.handlers !== null)
})

test('/stop calls rt.stopChat for a Bot target', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  let called = 0
  s.rt.stopChat = async () => { called += 1; return true }
  await dm(s, 'u1', '/stop')
  assert.equal(called, 1)
  assert.match(s.fake.sent.at(-1).text, /Stopped|已停/)
  await dm(s, 'u1', '/stop@fakebot')
  assert.equal(called, 2)
})

test('im-add keeps secrets out of state, im-remove deletes them and the runtime file', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  const secretNames = Object.values(one.secrets)
  assert.equal(secretNames.length, 1)
  const saved = JSON.parse((await import('node:fs')).readFileSync(join(s.home, 'secrets.json'), 'utf8'))
  assert.equal(saved.secrets[0].name, secretNames[0])
  assert.deepEqual(saved.secrets[0].scope, [])
  const view = s.rt.imView()
  assert.equal(view.connections[0].id, conn.id)
  assert.ok(!JSON.stringify(view).includes('tok-1234'))
  await s.rt.imEndpoint('im-remove', { id: conn.id })
  assert.equal(s.rt.state.im.connections[conn.id], undefined)
  const after = JSON.parse((await import('node:fs')).readFileSync(join(s.home, 'secrets.json'), 'utf8'))
  assert.equal(after.secrets.length, 0)
  const { existsSync } = await import('node:fs')
  assert.equal(existsSync(join(s.home, 'im', `${conn.id}.json`)), false)
})

test('a deleted Bot target gets the unbound reply', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.botId = 'gone'
  await s.rt.save()
  s.fake.sent.length = 0
  await dm(s, 'u1', 'hi')
  assert.match(s.fake.sent.at(-1).text, /not bound|还没绑定/)
  assert.equal(s.prompts.length, 0)
})

test('a permanent send error shows in the status and is not retried; a network error resends in order', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.fails.push(Object.assign(new Error('forbidden'), { status: 403, permanent: true }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'will fail' }] } })
  await s.flush()
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  assert.match(s.rt.imStatusView()[conn.id].error, /forbidden/)
  const before = s.fake.sent.length
  await s.flush()
  assert.equal(s.fake.sent.length, before, 'permanent failure is not retried')
  s.fake.fails.push(Object.assign(new Error('network down'), {}))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'first' }] } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'second' }] } })
  await s.flush()
  await delay(20)
  await s.rt.imEndpoint('im-retry', { id: conn.id })
})

test('a weixin QR login creates the connection paired with the scanning owner', async (t) => {
  const s = await start({ platform: 'weixin', adapter: {
    ...fakeAdapter(),
    id: 'weixin',
    async loginStart() { return { loginId: 'l1', qr: 'weixin://qr/abc', expiresAt: Date.now() + 60_000 } },
    async loginWait() {
      this.waits = (this.waits ?? 0) + 1
      if (this.waits < 2) return { status: 'waiting' }
      return {
        status: 'done',
        connection: { settings: { baseUrl: 'http://ilink/' }, secrets: { token: 'wx-tok' }, account: { id: 'bot-9', name: 'wxbot' } },
        owner: { id: 'owner-1', name: 'Fei' },
      }
    },
  } })
  t.after(s.stop)
  const login = await s.rt.imEndpoint('im-login-start', { platform: 'weixin', botId: 'a' })
  assert.equal(login.qr, 'weixin://qr/abc')
  const waiting = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: 'l1' })
  assert.deepEqual(waiting, { status: 'waiting' })
  const done = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: 'l1' })
  assert.equal(done.status, 'done')
  const conn = s.rt.state.im.connections[done.id]
  assert.ok(conn, 'connection created on confirm')
  assert.equal(conn.platform, 'weixin')
  assert.deepEqual(conn.paired, [{ id: 'owner-1', name: 'Fei', at: conn.paired[0].at }])
  assert.equal(conn.chats['owner-1'].kind, 'direct')
  assert.equal(conn.secrets.token, `IM_WEIXIN_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`, 'the token is stored as a secret')
  assert.equal(s.rt.secretValue(conn.secrets.token), 'wx-tok')
  assert.equal(conn.settings.baseUrl, 'http://ilink/')
})

test('a platform status error is redacted of the stored secret', async (t) => {
  const s = await start({ adapter: (() => {
    const adapter = fakeAdapter()
    const connect = adapter.connect
    adapter.connect = (fields, env, handlers) => {
      const handle = connect(fields, env, handlers)
      handlers.onStatus({ state: 'error', error: 'platform echoed the token tok-1234 back' })
      return handle
    }
    return adapter
  })() })
  t.after(s.stop)
  const conn = await add(s)
  await s.flush()
  const status = s.rt.imStatusView()[conn.id]
  assert.equal(status.state, 'error')
  assert.ok(!status.error.includes('tok-1234'), 'the token is redacted')
})
test('WeCom links review, explicit file delivery and follow-ups to one paired direct request', async t => {
  const s = await start({ platform: 'wecom' })
  t.after(s.stop)
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'wecom-out-')))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'One', at: 1 }, { id: 'u2', name: 'Two', at: 2 })
  one.chats['dm-u2'] = { kind: 'direct', title: 'Two', at: 2 }
  s.rt.state.bots.a.workDir = path
  writeFileSync(join(path, 'result.txt'), 'report')
  writeFileSync(join(path, 'view.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  await s.rt.save()
  await dm(s, 'u1', 'incomplete', { mediaFailed: true })
  assert.equal(s.prompts.length, 0)
  s.fake.sent.length = 0
  await dm(s, 'u1', 'make a report')
  assert.equal(s.prompts.length, 1)
  const { requestId: rpcId, content } = s.prompts[0]
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId }, content })
  s.emitEvent('a', 'tool/result', { message: { toolCallId: 'x', content: [{ type: 'text', text: 'local log line\n# pass 42\n# fail 0\nnot for preview' }] } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: '[report](result.txt) ![image](view.png) [invalid](../bad.txt)' }] } })
  await dm(s, 'u1', '验收')
  await s.flush()
  assert.equal(s.fake.sent.length, 2)
  assert.ok(s.fake.sent.every(x => x.chat.key === 'dm-u1' && !x.file && !x.image))
  assert.match(s.fake.sent[0].text, /1\. result.txt/)
  s.rt.state.questions.a = { id: 'review-q', question: 'Only for One?', options: [{ label: 'yes' }, { label: 'no' }] }
  await s.rt.save()
  await s.flush()
  const cards = s.fake.sent.filter(item => item.buttons)
  assert.deepEqual(cards.map(item => item.chat.key), ['dm-u1', 'dm-u1'])
  assert.deepEqual(cards[0].buttons.map(button => button.label), ['result.txt', 'view.png'])
  assert.match(cards[1].buttons[0].data, /^q:/)
  delete s.rt.state.questions.a
  await s.rt.save()
  await dm(s, 'u2', '文件 1')
  assert.equal(s.fake.sent.at(-1).file, undefined)
  await dm(s, 'u1', '文件 1')
  await dm(s, 'u1', '/file 2')
  for (let i = 0; i < 100 && !s.fake.sent.at(-1).image; i++) await s.flush()
  assert.equal(s.fake.sent.at(-2).file, 'result.txt')
  assert.equal(s.fake.sent.at(-1).image, 'view.png')
  const [task] = await s.rt.reviewRequest({ op: 'list' })
  assert.equal(task.count, 2)
  const detail = await s.rt.reviewRequest({ op: 'get', id: task.id })
  assert.deepEqual(detail.tests, ['pass 42', 'fail 0'])
  assert.ok(!JSON.stringify(detail).includes('not for preview'))
  const { chunk } = await s.rt.reviewRequest({ op: 'file', id: task.id, index: 0, offset: 0 })
  assert.equal(Buffer.from(chunk, 'base64').toString(), 'report')
  writeFileSync(join(path, 'result.txt'), 'changed')
  await assert.rejects(s.rt.reviewRequest({ op: 'file', id: task.id, index: 0, offset: 0 }))
  assert.equal(s.prompts.length, 1)
  await s.rt.reviewRequest({ op: 'send', id: task.id, text: 'one more change' })
  assert.equal(s.prompts[1].sessionId, 'a')
  await assert.rejects(s.rt.reviewRequest({ op: 'send', id: task.id, text: 'duplicate' }))
  one.paired = []
  await s.rt.save()
  assert.deepEqual(await s.rt.reviewRequest({ op: 'list' }), [])
  await assert.rejects(s.rt.reviewRequest({ op: 'get', id: task.id }))
})

test('WeCom review excludes isolated Bots, group chats and unrelated turns', async t => {
  const s = await start({ platform: 'wecom' })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'One', at: 1 })
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await gm(s, 'u1', 'group job')
  s.rt.state.bots.a.isolation = true
  await dm(s, 'u1', 'isolation job')
  assert.deepEqual(await s.rt.reviewRequest({ op: 'list' }), [])
  s.rt.state.bots.a.isolation = false
  await dm(s, 'u1', 'review this')
  const { content, requestId: rpcId } = s.prompts.at(-1)
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId }, content })
  s.emitEvent('a', 'user/message', { source: { kind: 'user' }, content })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'unrelated' }] } })
  const [task] = await s.rt.reviewRequest({ op: 'list' })
  assert.equal((await s.rt.reviewRequest({ op: 'get', id: task.id })).text, '')
  one.chats['dm-u1'].target = { botId: 'b' }
  assert.deepEqual(await s.rt.reviewRequest({ op: 'list' }), [])
})

async function fileChat(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wecom-links-')))
  const home = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previous = process.env[home]
  process.env[home] = root
  t.after(() => {
    if (previous === undefined) delete process.env[home]
    else process.env[home] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const folder = join(root, 'team')
  const desktop = join(root, 'Desktop')
  mkdirSync(folder)
  mkdirSync(desktop)
  const s = await start({ platform: 'wecom' })
  t.after(s.stop)
  const { id } = await add(s)
  const conn = s.rt.state.im.connections[id]
  const chat = { key: 'one', kind: 'direct', title: 'One' }
  const sender = { id: 'one' }
  conn.paired.push({ id: 'one', name: 'One', at: 1 })
  conn.chats.one = { kind: 'direct', title: 'One', at: 1 }
  s.ctx.workspaceRegistry.get = () => ({ path: folder })
  const history = new Map()
  s.ctx.sessionController.page = async ({ address, throughSeq }) => {
    assert.equal(address.sessionId, 'a')
    return { records: [...history.values()].filter(event => event.seq <= throughSeq).map(event => ({ event })) }
  }
  const reply = (seq, text) => {
    const data = { turn: seq, message: { content: [{ type: 'text', text }, { type: 'tool-call', name: 'fixture' }] } }
    const event = { type: 'assistant/message', data, seq }
    history.set(seq, event)
    s.emitEvent('a', event.type, data, seq)
  }
  const wait = async check => {
    for (let i = 0; i < 150 && !check(); i++) await s.flush()
    assert.ok(check())
  }
  const ask = text => s.fake.handlers.onMessage({ chat, sender, text })
  const tap = (button, extra) => s.fake.handlers.onAction({ chat, sender, data: button.data, ...extra })
  const deliveries = () => s.fake.sent.filter(x => x.image || x.file)
  const link = (path, inline = false) => (inline ? '!' : '') + '[item](<' + path.replaceAll('\\', '/') + '>)'
  return { ...s, folder, desktop, conn, history, reply, wait, ask, tap, deliveries, link }
}

async function liveReview(t) {
  const s = await fileChat(t)
  const turn = 8
  s.emitEvent('a', 'turn/start', { turn })
  const open = async step => {
    await s.ask('follow-up ' + step)
    const { requestId: rpcId, content } = s.prompts.at(-1)
    s.emitEvent('a', 'step/start', { turn, step })
    s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId }, content })
    return rpcId
  }
  const commit = (step, texts) => {
    const data = { turn, step, message: { content: texts.map(text => ({ type: 'text', text })) } }
    const seq = 500 + step
    s.history.set(seq, { type: 'assistant/message', data, seq })
    s.emitEvent('a', 'assistant/message', data, seq)
  }
  return { ...s, open, commit, early: (i, body) => s.rt.publishCodexReply('a', i, body) }
}

test('WeCom private controls keep normal instructions, confirm steering on acceptance and queue only on request', async t => {
  const s = await liveReview(t)
  await s.open(1)
  const controls = ['/queue next', '排队：later', '/steer replace', '插话：correct', '停止后再检查', '排队处理这个问题']
  for (const q of controls) await s.ask(q)
  const submitted = s.prompts.slice(1)
  assert.deepEqual(submitted.map(p => p.mode), ['queue', 'queue', 'steer', 'steer', 'steer', 'steer'])
  assert.deepEqual(submitted.map(p => p.content[0].text), ['next', 'later', 'replace', 'correct', ...controls.slice(4)])
  await s.flush()
  assert.equal(s.fake.sent.length, 2)
  s.rt.codexSteerResult('b', submitted[2].requestId, true)
  s.rt.codexSteerResult('a', submitted[2].requestId, true)
  s.rt.codexSteerResult('a', submitted[2].requestId, true)
  s.rt.codexSteerResult('a', submitted[4].requestId, true)
  s.rt.codexSteerResult('a', submitted[5].requestId, false)
  await s.flush()
  assert.equal(s.fake.sent.length, 4)
  assert.match(s.fake.sent[2].text, /已接收|accepted/)
  assert.match(s.fake.sent[3].text, /未自动重发|No automatic retry/)
  let stops = 0
  s.rt.stopChat = async id => { assert.equal(id, 'a'); stops++; return true }
  await s.ask('停止当前任务')
  await s.ask('/stop')
  assert.equal(stops, 2)
  await s.flush()
  assert.match(s.fake.sent.at(-1).text, /可能仍在运行|may still be running/)
  assert.equal(s.prompts.length, 7)
})

test('WeCom answers only standalone status checks from the running direct owner, without replacing its task', async t => {
  const s = await liveReview(t)
  await s.open(3)
  const [original] = await s.rt.reviewRequest({ op: 'list' })
  const notes = []
  s.rt.codexProgress = () => ({ remember: q => notes.push(q) })
  const live = s.rt.live.get('a')
  live.since = Date.now() - 198000
  live.step = 'private thought'
  const ping = (text, messageId, extra) => s.fake.handlers.onMessage({
    chat: { key: 'one', kind: 'direct' }, sender: { id: 'one' }, text, messageId, ...extra,
  })
  const checks = ['怎么样了？', '还在吗', '回我一下！', '卡住了吗？']
  await ping(checks[0], 'same')
  await ping(checks[0], 'same')
  s.emitEvent('a', 'tool/call', { callId: 'id', name: 'private_tool', arguments: 'private arguments' })
  await ping(checks[1], 'second')
  s.emitEvent('a', 'tool/result', { callId: 'id', message: { content: [{ type: 'text', text: 'private result' }] } })
  await ping(checks[2], 'third')
  await ping(checks[3], 'fourth')
  await s.wait(() => notes.length >= 4)
  assert.deepEqual(notes, checks)
  assert.equal(s.prompts.length, 1)
  assert.deepEqual(await s.rt.reviewRequest({ op: 'list' }), [original])
  const replies = s.fake.sent.map(m => m.text)
  assert.equal(replies.length, 4)
  assert.match(replies[0], /当前步骤 3.*本轮已用19\d 秒/)
  assert.match(replies[1], /工具调用中/)
  assert.match(replies[2], /距上次工具返回/)
  assert.match(replies[3], /不能判断/)
  assert.doesNotMatch(replies.join(''), /private|follow-up|排队|queued/i)
  const mixed = ['怎么样了？继续测试', '还在吗，先停一下', '回我一下结果', '卡住了吗？\n改用方案二']
  for (const q of mixed) await s.ask(q)
  assert.deepEqual(s.prompts.slice(1).map(p => p.content[0].text), mixed)
  s.rt.waitsForApproval = id => id === 'a'
  await s.ask('进度')
  await s.wait(() => s.fake.sent.length === 5)
  assert.match(s.fake.sent[4].text, /等待你的审批/)
  assert.deepEqual(notes, checks)
  await ping('还在吗', 'media', { images: [{ mediaType: 'image/png', data: 'aQ==' }] })
  assert.equal(s.prompts.at(-1).content[1].type, 'image')
  assert.equal(s.fake.sent.length, 5)
})

test('WeCom keeps pending status checks across a burst from the same private owner only', async t => {
  const s = await liveReview(t)
  await s.open(1)
  const seen = []
  s.rt.codexProgress = () => ({ remember: question => seen.push(question) })
  const check = (text, messageId) => s.fake.handlers.onMessage({
    chat: { key: 'one', kind: 'direct' }, sender: { id: 'one' }, text, messageId,
  })
  const questions = ['怎么样了？', '还在吗', '回我一下！', '卡住了吗？']
  const pending = Promise.withResolvers()
  s.fake.sendGate = pending.promise
  try {
    for (const question of questions) await check(question, question)
    await s.open(2)
    await check(questions[0], questions[0])
  } finally { pending.resolve() }
  await s.flush()
  assert.deepEqual(seen, questions)
  assert.equal(s.fake.sent.length, 4)
  const held = Promise.withResolvers()
  s.fake.sendGate = held.promise
  try {
    await check('还在吗', 'while active')
    await check('回我一下', 'behind')
    s.emitEvent('a', 'user/message', { source: { kind: 'user' } })
    await s.open(3)
  } finally { held.resolve() }
  await s.flush()
  assert.deepEqual(seen, questions)
  assert.equal(s.fake.sent.length, 5)
})

test('WeCom never sends a live status to another chat, a revoked sender or from a hidden turn', async t => {
  const s = await liveReview(t)
  await s.open(1)
  const notes = []
  s.rt.codexProgress = () => ({ remember: text => notes.push(text) })
  s.conn.chats.group = { kind: 'group', target: { botId: 'a' } }
  await s.fake.handlers.onMessage({ chat: { key: 'group', kind: 'group' }, sender: { id: 'one' }, text: '怎么样了', mentioned: true })
  s.rt.state.exchangeTurns.a = [8]
  await s.ask('卡住了吗')
  assert.deepEqual(s.prompts.slice(1).map(p => p.content[0].text), ['怎么样了', '卡住了吗'])
  s.rt.state.exchangeTurns.a = []
  s.conn.paired = []
  await s.ask('还在吗')
  await s.flush()
  assert.ok(!s.fake.sent.some(m => /本轮|工具调用|审批/.test(m.text)))
  assert.deepEqual(notes, [])
})

test('WeCom posts async citations and text before commit, then numbers a retained screenshot once', async t => {
  const s = await liveReview(t)
  const path = join(s.desktop, 'local capture.png')
  writeFileSync(path, Buffer.from('89504e470d0a1a0a', 'hex'))
  s.conn.chats.group = { kind: 'group', target: { botId: 'a' } }
  await s.open(1)
  const citation = 'See [reference](https://example.org/guide.html#usage).'
  const plain = 'The check passed.'
  const screenshot = s.link(path, true)
  const bodies = () => s.fake.sent.map(m => m.text)
  s.early(0, citation)
  s.early(1, plain)
  s.early(2, screenshot)
  await s.wait(() => bodies().length >= 2)
  assert.deepEqual(bodies(), [citation, plain])
  assert.equal(s.deliveries().length, 0)
  s.commit(1, [citation, plain, screenshot])
  await s.wait(() => s.fake.sent.some(m => m.buttons))
  assert.equal(s.fake.sent.length, 3)
  assert.match(bodies()[2], /1\. local capture\.png/)
  assert.doesNotMatch(bodies()[2], /Desktop/)
  await s.ask('文件 1')
  await s.wait(() => s.deliveries().length === 1)
  assert.equal(s.deliveries()[0].image, 'local capture.png')
  assert.ok(s.fake.sent.every(m => m.chat.key === 'one'))
})

test('WeCom suppresses only the posted positions, keeps equal answers and respects visibility and owner changes', async t => {
  const s = await liveReview(t)
  await s.open(1)
  s.early(0, 'yes')
  s.early(0, 'yes')
  s.early(1, 'yes')
  s.commit(1, ['yes', 'yes', 'yes'])
  await s.wait(() => s.fake.sent.length >= 3)
  assert.deepEqual(s.fake.sent.map(m => m.text), ['yes', 'yes', 'yes'])
  await s.open(2)
  s.rt.state.exchangeTurns.a = [8]
  s.early(0, 'hidden')
  s.commit(2, ['hidden'])
  s.rt.state.exchangeTurns.a = []
  await s.open(3)
  s.early(0, '[file](result.pdf)')
  s.early(1, 'must wait behind file')
  await s.flush()
  assert.equal(s.fake.sent.length, 3)
  s.commit(3, ['[file](result.pdf)', 'must wait behind file'])
  await s.wait(() => s.fake.sent.length === 5)
  assert.equal(s.fake.sent[4].text, 'must wait behind file')
  await s.open(4)
  s.emitEvent('a', 'user/message', { source: { kind: 'user' } })
  s.early(0, 'other owner')
  await s.open(5)
  s.conn.paired = []
  s.early(0, 'revoked')
  s.commit(5, ['revoked'])
  await s.flush()
  assert.equal(s.fake.sent.length, 5)
})

test('WeCom offers retained private reply files on resume and mid-tool, only on explicit selection', async t => {
  const s = await fileChat(t)
  const image = join(s.desktop, '示意 图.png')
  const doc = join(s.folder, '交付 说明.md')
  writeFileSync(image, Buffer.from('89504e470d0a1a0a', 'hex'))
  writeFileSync(doc, 'report')
  s.emitEvent('a', 'user/message', { source: { kind: 'bot', role: 'resume', resumed: true } })
  s.reply(4197, s.link(image) + '\n' + s.link(doc))
  await s.wait(() => s.fake.sent.length)
  const first = s.fake.sent[0]
  assert.deepEqual(first.buttons.map(b => b.label), ['示意 图.png', '交付 说明.md'])
  assert.doesNotMatch(first.text, /Desktop|[<>]/)
  assert.deepEqual(await s.rt.reviewRequest({ op: 'list' }), [])
  for (const text of ['one', 'two']) {
    await s.ask(text)
    const { requestId: rpcId, content } = s.prompts.at(-1)
    s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId }, content })
  }
  s.reply(4212, s.link(image, true) + ' [report](交付%20说明.md)')
  await s.wait(() => s.fake.sent.length === 2)
  const last = s.fake.sent[1]
  assert.deepEqual(last.buttons.map(b => b.label), ['示意 图.png', '交付 说明.md'])
  assert.equal(s.deliveries().length, 0)
  const [task] = await s.rt.reviewRequest({ op: 'list' })
  assert.equal(task.count, 1)
  const fromBrowser = await s.rt.reviewRequest({ op: 'file', id: task.id, index: 0, offset: 0 })
  assert.equal(Buffer.from(fromBrowser.chunk, 'base64').toString(), 'report')
  await assert.rejects(s.rt.reviewRequest({ op: 'file', id: task.id, index: 1, offset: 0 }))
  await s.tap(first.buttons[1])
  await s.tap(last.buttons[0])
  await s.tap(last.buttons[0])
  await s.ask('文件 1')
  await s.wait(() => s.deliveries().length === 3)
  assert.deepEqual(s.deliveries().map(x => x.image ?? x.file), ['交付 说明.md', '示意 图.png', '示意 图.png'])
  assert.equal(s.prompts.length, 2)
})

test('WeCom attachment choices reject another user, group, missing event, changed bytes and revoked grants', async t => {
  const s = await fileChat(t)
  const file = join(s.folder, 'view.md')
  const link = s.link(file)
  writeFileSync(file, 'content')
  const page = s.ctx.sessionController.page
  s.ctx.sessionController.page = async opts => {
    if (opts.throughSeq === 1) await delay(25)
    return page(opts)
  }
  s.reply(1, 'one ' + link)
  s.reply(2, 'two ' + link)
  await s.wait(() => s.fake.sent.length === 2)
  assert.deepEqual(s.fake.sent.map(entry => entry.text.split(' ')[0]), ['one', 'two'])
  const [first, second] = s.fake.sent.map(entry => entry.buttons[0])
  s.conn.paired.push({ id: 'two', at: 2 })
  await s.tap(first, { sender: { id: 'two' } })
  await s.tap(first, { chat: { key: 'one', kind: 'group' } })
  await s.tap(first, { chat: { key: 'other', kind: 'direct' } })
  await s.flush()
  assert.equal(s.deliveries().length, 0)
  const sent = s.fake.sent.length
  s.history.delete(2)
  await s.tap(second)
  await s.wait(() => s.fake.sent.length === sent + 1)
  assert.equal(s.deliveries().length, 0)
  writeFileSync(file, 'replacement')
  await s.tap(first)
  await s.wait(() => s.fake.sent.length === sent + 2)
  assert.equal(s.deliveries().length, 0)
  s.reply(3, link)
  await s.wait(() => s.fake.sent.length === sent + 3)
  const again = s.fake.sent.at(-1).buttons[0]
  s.conn.chats.one.target = { botId: 'b' }
  await s.tap(again)
  s.conn.paired = []
  await s.tap(again)
  await s.flush()
  assert.equal(s.deliveries().length, 0)
  assert.equal(s.prompts.length, 0)
})

test('WeCom keeps code and blocked paths out of private file choices and does not grant mirrored files to multiple recipients', async t => {
  const s = await fileChat(t)
  const paths = ['view.svg', 'report.html', 'data.json', 'settings.json', 'ignored.txt', 'nested/code.md', 'secret.json']
    .map(name => join(s.folder, name))
  mkdirSync(join(s.folder, 'nested', '.git'), { recursive: true })
  for (const path of paths) writeFileSync(path, 'content')
  const outside = join(s.desktop, 'outside.md')
  writeFileSync(outside, 'blocked')
  const body = [paths[0], paths[1], paths[2], paths[3], paths[5], paths[6], outside].map(path => s.link(path)).join(' ') +
    ' `' + s.link(paths[4]) + '`'
  s.reply(30, body)
  await s.wait(() => s.fake.sent.length)
  assert.deepEqual(s.fake.sent[0].buttons.map(b => b.label), ['view.svg', 'report.html', 'data.json'])
  for (const button of s.fake.sent[0].buttons) await s.tap(button)
  await s.wait(() => s.deliveries().length === 3)
  assert.deepEqual(s.deliveries().map(item => item.file), ['view.svg', 'report.html', 'data.json'])
  s.conn.paired.push({ id: 'two', at: 2 })
  s.conn.chats.two = { kind: 'direct', title: 'Two', at: 2 }
  s.reply(31, body)
  await s.flush()
  assert.equal(s.fake.sent.filter(e => e.buttons).length, 1)
})

test('standalone WeCom controls tolerate punctuation without swallowing mixed instructions', async t => {
  const s = await liveReview(t)
  await s.open(1)
  const checks = ['进度？', '现在进度如何？', '好了吗', '处理完了吗', '在吗', '现在进度如何 ?', '还在吗！', '/status']
  for (const text of checks) await s.ask(text)
  await s.wait(() => s.fake.sent.length === checks.length)
  assert.ok(s.fake.sent.every(m => /本轮|步骤/.test(m.text)))
  let stops = 0
  s.rt.stopChat = () => { stops++; return true }
  for (const text of ['停一下', '先停一下！', '停', '停止当前回合']) await s.ask(text)
  for (const text of ['取消', '暂停', '不用做了', '先别继续']) await s.ask(text)
  await s.flush()
  assert.equal(stops, 4)
  assert.ok(s.fake.sent.slice(-4).every(m => m.text.includes('/stop')))
  const normal = ['别停，继续做', '好了吗？顺便再做一份', '现在进度如何？\n请补上参数', '取消第一个计划']
  for (const text of normal) await s.ask(text)
  assert.deepEqual(s.prompts.slice(1).map(p => p.content[0].text), normal)
  s.emitEvent('a', 'turn/end', { turn: 8, reason: { kind: 'aborted' } })
  await s.ask('在吗')
  assert.equal(s.prompts.at(-1).content[0].text, '在吗')
})

test('a refused WeCom steer reports the fallback once without resubmitting', async t => {
  const s = await liveReview(t)
  await s.open(1)
  await s.ask('/steer change it')
  const { requestId } = s.prompts.at(-1)
  for (const result of ['queued', 'queued', true]) s.rt.codexSteerResult('a', requestId, result)
  await s.flush()
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /queued|排队/)
  assert.equal(s.prompts.length, 2)
})

test('WeCom reports rejection, failed execution and empty completion without internal details', async t => {
  const s = await liveReview(t)
  const send = s.rt.sendUser
  s.rt.sendUser = async () => { throw new Error('internal diagnostic should not cross') }
  await s.ask('request')
  await s.wait(() => s.fake.sent.length === 1)
  const [failed] = await s.rt.reviewRequest({ op: 'list' })
  assert.equal(failed.issue, 'admission')
  assert.equal(s.prompts.length, 0)
  s.rt.sendUser = send
  for (const [index, kind] of ['error', 'completed', 'aborted'].entries()) {
    const turn = 9 + index
    s.emitEvent('a', 'turn/start', { turn })
    await s.open(index + 1)
    s.emitEvent('a', 'turn/end', { turn, reason: { kind, error: { message: 'internal diagnostic' } } })
  }
  await s.flush()
  assert.equal(s.fake.sent.length, 3)
  assert.deepEqual((await s.rt.reviewRequest({ op: 'list' })).map(task => task.issue), [undefined, 'empty', 'error', 'admission'])
  assert.doesNotMatch(s.fake.sent.map(m => m.text).join(''), /internal diagnostic/)
})

for (const [reason, issue] of [[{ permanent: true }, 'failed'], [{ unknown: true }, 'unknown'], [{ written: true }, 'unknown']]) {
  test('WeCom retains a review and never replays a body after ' + Object.keys(reason)[0], async t => {
    const s = await liveReview(t)
    const diagnostics = []
    s.rt.noteFailure = item => diagnostics.push(item)
    await s.open(1)
    s.fake.fails.push(Object.assign(new Error('internal failure'), reason))
    s.early(0, 'answer')
    s.commit(1, ['answer'])
    s.emitEvent('a', 'turn/end', { turn: 8, reason: { kind: 'completed' } })
    await s.wait(() => s.fake.sent.length === 2)
    assert.equal(s.fake.sent.filter(m => m.text === 'answer').length, 1)
    const [task] = await s.rt.reviewRequest({ op: 'list' })
    assert.equal(task.delivery, issue)
    assert.equal((await s.rt.reviewRequest({ op: 'get', id: task.id })).text, 'answer')
    assert.ok(diagnostics.some(d => d.code === 'wecom/' + issue))
    assert.doesNotMatch(JSON.stringify(diagnostics), /internal failure|answer/)
    await s.ask('/status')
    await s.flush()
    assert.match(s.fake.sent.at(-1).text, /\/review|验收/)
  })
}

test('quiet turns get one factual notice, never after a reply, check, revocation or hidden turn', async t => {
  const s = await liveReview(t)
  const callbacks = []
  const timer = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 30_000) return timer(fn, ms, ...args)
    callbacks.push(fn)
    return { unref() {} }
  })
  await s.open(1)
  const first = callbacks.at(-1)
  await s.open(2)
  first()
  callbacks.at(-1)()
  await s.flush()
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /Still working|本轮/)
  await s.open(3)
  s.commit(3, ['done'])
  callbacks.at(-1)()
  await s.open(4)
  await s.ask('在吗')
  callbacks.at(-1)()
  await s.flush()
  assert.equal(s.fake.sent.length, 3)
  await s.open(5)
  s.rt.state.exchangeTurns.a = [8]
  callbacks.at(-1)()
  s.rt.state.exchangeTurns.a = []
  await s.open(6)
  s.conn.paired = []
  callbacks.at(-1)()
  await s.flush()
  assert.equal(s.fake.sent.length, 3)
})

test('a held tool reply requires one uninterrupted owner and never crosses the file barrier', async t => {
  const s = await liveReview(t)
  await s.open(1)
  const messages = []
  s.rt.privateSteers = () => messages
  const publish = body => s.rt.publishCodexReply('a', 0, body, new Set(['held']))
  messages.push({ id: 'held', source: { rpcId: 'desktop' } })
  assert.equal(publish('unowned'), undefined)
  await s.ask('quick reply')
  messages[0].source.rpcId = s.prompts.at(-1).requestId
  assert.equal(publish('[file](result.pdf)'), undefined)
  s.rt.state.exchangeTurns.a = [8]
  assert.equal(publish('hidden'), undefined)
  s.rt.state.exchangeTurns.a = []
  const receipt = publish('paired')
  assert.ok(receipt)
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'desktop' } })
  s.emitEvent('a', 'step/start', { turn: 8, step: 2 })
  s.rt.bindCodexReply('a', 0, 'paired', receipt)
  s.commit(2, ['paired'])
  await s.flush()
  assert.deepEqual(s.fake.sent, [])
})

test('32 queued WeCom tasks cannot evict a running owner and overload is explicit before admission', async t => {
  const s = await liveReview(t)
  await s.open(1)
  for (let i = 0; i < 32; i++) await s.ask('/queue task ' + i)
  assert.equal((await s.rt.reviewRequest({ op: 'list' })).length, 33)
  s.commit(1, ['first result'])
  await s.wait(() => s.fake.sent.some(m => m.text === 'first result'))
  for (let i = 32; i < 128; i++) await s.ask('/queue task ' + i)
  await s.flush()
  assert.equal(s.prompts.length, 128)
  assert.match(s.fake.sent.at(-1).text, /Queue full|任务太多/)
  s.emitEvent('a', 'turn/end', { turn: 8, reason: { kind: 'completed' } })
  await s.ask('/queue now available')
  assert.equal(s.prompts.length, 129)
  assert.equal(s.fake.sent.filter(m => m.text === 'first result').length, 1)
})

test('a desktop reply offers one numbered WeCom list across relative file blocks, tied to retained bytes', async t => {
  const s = await fileChat(t)
  writeFileSync(join(s.folder, 'first file.docx'), 'word')
  writeFileSync(join(s.folder, 'second.pdf'), 'pdf')
  const data = { turn: 8, step: 1, message: { content: [
    { type: 'text', text: '[Word](./first%20file.docx)' },
    { type: 'text', text: '[PDF](second.pdf)' },
  ] } }
  s.history.set(302, { type: 'assistant/message', data, seq: 302 })
  s.emitEvent('a', 'assistant/message', data, 302)
  await s.wait(() => s.fake.sent.length === 2)
  const cards = s.fake.sent.filter(m => m.buttons)
  assert.equal(cards.length, 1)
  assert.deepEqual(cards[0].buttons.map(b => b.label), ['first file.docx', 'second.pdf'])
  assert.match(cards[0].text, /1\. first file.docx\n2\. second.pdf/)
  assert.ok(s.fake.sent.every(m => !m.text.includes('](')))
  assert.deepEqual(s.deliveries(), [])
  await s.ask('文件 1、2 1')
  await s.wait(() => s.deliveries().length === 2)
  assert.deepEqual(s.deliveries().map(m => m.file), ['first file.docx', 'second.pdf'])
  assert.deepEqual(await s.rt.reviewRequest({ op: 'list' }), [])
  s.history.delete(302)
  await s.tap(cards[0].buttons[0])
  await s.wait(() => s.fake.sent.length === 5)
  assert.equal(s.deliveries().length, 2)
  assert.match(s.fake.sent.at(-1).text, /fresh copy|不可用/)
})

test('WeCom file commands survive chat and queue changes but ask before reusing an ambiguous number', async t => {
  const s = await liveReview(t)
  for (const name of ['one.docx', 'two.pdf', 'three.pdf']) writeFileSync(join(s.folder, name), name)
  await s.open(1)
  s.commit(1, ['[word](one.docx) [pdf](two.pdf)'])
  await s.wait(() => s.fake.sent.length === 1)
  const card = s.fake.sent[0]
  const tag = card.text.match(/#[a-f0-9]{8}/)[0]
  await s.open(2)
  s.commit(2, ['nothing attached'])
  await s.ask('/queue new job')
  const count = s.prompts.length
  await s.ask('文件 1 9')
  await s.ask('/files')
  await s.ask('/file 2')
  await s.wait(() => s.deliveries().length === 1)
  assert.deepEqual(s.deliveries().map(m => m.file), ['two.pdf'])
  assert.equal(s.prompts.length, count)
  await s.open(3)
  s.commit(3, ['[new](three.pdf)'])
  await s.ask('文件 1')
  await s.flush()
  assert.equal(s.deliveries().length, 1)
  assert.match(s.fake.sent.at(-1).text, /Multiple lists|多份文件清单/)
  await s.ask('文件 1')
  await s.ask('文件 ' + tag + ' 全部')
  await s.tap(card.buttons[1])
  await s.wait(() => s.deliveries().length === 5)
  assert.deepEqual(s.deliveries().map(m => m.file), ['two.pdf', 'three.pdf', 'one.docx', 'two.pdf', 'two.pdf'])
  await s.tap(card.buttons[1])
  await s.flush()
  assert.match(s.fake.sent.at(-1).text, /expired|失效/)
  await s.ask('/file #' + (tag === '#00000000' ? '11111111' : '00000000') + ' 1')
  await s.flush()
  assert.equal(s.deliveries().length, 5)
  assert.equal(s.prompts.length, count + 1)
  await s.ask('文件 1 2 请合并成一个')
  assert.equal(s.prompts.at(-1).content[0].text, '文件 1 2 请合并成一个')
})

test('relative desktop choices never authorize traversal, nested projects or another chat', async t => {
  const s = await fileChat(t)
  mkdirSync(join(s.folder, 'nested', '.git'), { recursive: true })
  writeFileSync(join(s.folder, 'nested', 'out.pdf'), 'nested')
  writeFileSync(join(s.folder, 'out.pdf'), 'visible')
  writeFileSync(join(s.folder, 'settings.json'), '{}')
  writeFileSync(join(s.desktop, 'outside.pdf'), 'outside')
  s.reply(401, ['%2e%2e/Desktop/outside.pdf', 'nested/out.pdf', 'settings.json', 'out.pdf'].map(f => '[doc](' + f + ')').join(' '))
  await s.wait(() => s.fake.sent.length === 1)
  const [list] = s.fake.sent
  assert.deepEqual(list.buttons.map(b => b.label), ['out.pdf'])
  assert.doesNotMatch(list.text, /nested|outside\.pdf|settings|Desktop/)
  assert.match(list.text, /unavailable|不可用/)
  const tag = list.text.match(/#[a-f0-9]{8}/)[0]
  s.conn.paired.push({ id: 'other', at: 2 })
  s.conn.chats.other = { kind: 'direct', title: 'Other' }
  await s.fake.handlers.onMessage({ chat: { kind: 'direct', key: 'other' }, sender: { id: 'other' }, text: '文件 ' + tag + ' 全部' })
  await s.ask('/file 1')
  await s.tap(list.buttons[0])
  await s.flush()
  assert.equal(s.deliveries().length, 0)
  assert.equal(s.prompts.length, 0)
})

async function pairedQueries(t) {
  const seed = TEAM()
  seed.rooms = {}
  Object.assign(seed.bots.b, { model: 'local-codex-cli/fake', private: true, permission: 'read-only', workDir: tmpdir() })
  const s = await start({ platform: 'wecom', seed })
  t.after(s.stop)
  const api = s.rt.imEndpoint
  const { id } = await api('im-add', { platform: 'wecom', botId: 'b', fields: FIELDS.wecom })
  await api('im-update', { id, groupQuery: true })
  await gm(s, 'owner', 'pair')
  await api('im-pair', { id, senderId: 'owner', allow: true, groupQuery: true, chatKey: 'g1', title: 'Team' })
  s.fake.sent.length = 0
  const claim = (n = -1) => s.emitEvent('b', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(n).requestId } })
  const take = () => s.rt.groupQueries.take('b')
  const ask = async (text, sender = 'one') => { await gm(s, sender, text); claim(); return take()[0] }
  return { ...s, id, claim, take, ask }
}

test('group follow-ups read the preceding answer at execution, with bounded per-member context and expiry', async t => {
  const s = await pairedQueries(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await gm(s, 'one', 'question one')
  await gm(s, 'one', 'follow up')
  await gm(s, 'two', 'another member')
  for (const n of [0, 1, 2]) s.claim(n)
  const [first, second, other] = s.take()
  await first.publish('opening' + '文'.repeat(1900) + 'essential tail')
  await first.publish('duplicate')
  assert.equal(s.fake.sent.length, 1)
  assert.equal(second.previous[0], 'question one')
  assert.ok(second.previous[1].length <= 1200)
  assert.match(second.previous[1], /^opening[\s\S]*\[…\][\s\S]*essential tail$/)
  assert.equal(other.previous, undefined)
  assert.equal(other.earlier, undefined)
  await second.publish('answer two')
  const third = await s.ask('resume')
  assert.deepEqual(third.previous, ['follow up', 'answer two'])
  assert.deepEqual(third.earlier, [second.previous])
  await third.publish('answer three')
  const fourth = await s.ask('again')
  await fourth.publish('answer four')
  const fifth = await s.ask('last')
  assert.equal(fifth.earlier.length, 2)
  assert.ok(!JSON.stringify(fifth.earlier).includes('question one'))
  now += 900_001
  const fresh = await s.ask('after timeout')
  assert.equal(fresh.previous, undefined)
  assert.equal(fresh.earlier, undefined)
})

test('a query timeout notifies its group once, never runs late or posts after revocation', async t => {
  const s = await pairedQueries(t)
  const timers = []
  const timer = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 600_000) return timer(fn, ms, ...args)
    timers.push(fn)
    return { unref() {} }
  })
  await gm(s, 'one', 'private fixture text')
  timers[0]()
  timers[0]()
  s.claim()
  assert.deepEqual(s.take(), [])
  await s.flush()
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /10/)
  assert.doesNotMatch(s.fake.sent[0].text, /private fixture|one/)
  assert.equal(s.fake.sent[0].chat.key, 'g1')
  const claimed = await s.ask('claimed')
  timers[1]()
  await claimed.publish('answer')
  assert.equal(s.fake.sent.length, 2)
  await gm(s, 'one', 'revoked')
  await s.rt.imEndpoint('im-update', { id: s.id, enabled: false })
  timers[2]()
  await s.flush()
  assert.equal(s.fake.sent.length, 2)
  assert.equal(claimed.active(), false)
  await s.rt.imEndpoint('im-update', { id: s.id, enabled: true })
  assert.equal(claimed.active(), false)
  assert.equal((await s.ask('reconnected')).previous, undefined)
})

test('rejected group prompts never leave a live ticket or expose the underlying error', async t => {
  const s = await pairedQueries(t)
  let request
  s.rt.sendUser = async input => { request = input.requestId; throw new Error('private upstream reason') }
  await gm(s, 'one', 'help')
  s.emitEvent('b', 'user/message', { source: { kind: 'user', rpcId: request } })
  assert.deepEqual(s.take(), [])
  assert.equal(s.fake.sent.length, 1)
  assert.doesNotMatch(s.fake.sent[0].text, /private upstream reason/)
})
