import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import feishu, { decodeFrame, encodeFrame } from '../src/host/im/platforms/feishu.js'
import { fakeWsServer } from './fake-ws.js'

// A fake Feishu that answers only the calls the real service answers, with the
// real shapes: the tenant token is a string, /callback/ws/endpoint needs the
// Bearer token and the uppercase AppID/AppSecret body, and anything else is a
// 404. A regression to the old path, a token object or lowercase fields fails
// here instead of passing against a permissive mock.
async function fakeFeishu() {
  const calls = []
  const frames = []
  const replies = {}
  const tokens = []
  const json = (res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const authorized = (req) => req.headers.authorization === `Bearer ${tokens.at(-1)}`
  const refused = (res) => json(res, { code: 99991668, msg: 'user access token not support' })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const params = JSON.parse(body || '{}')
      calls.push({ method: req.method, path: req.url, params, auth: req.headers.authorization })
      const override = replies[req.url]
      if (override !== undefined) { json(res, override.result); return }
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        if (params.app_id !== 'cli_a1' || params.app_secret !== 'sec') { json(res, { code: 10003, msg: 'invalid param' }); return }
        const token = `fs-tok-${tokens.length + 1}`
        tokens.push(token)
        json(res, { code: 0, tenant_access_token: token, expire: 7200 })
        return
      }
      if (req.url === '/open-apis/bot/v3/info') {
        if (!authorized(req)) { refused(res); return }
        json(res, { code: 0, bot: { open_id: 'ou_bot', app_name: 'fakebot' } })
        return
      }
      if (req.method === 'POST' && req.url === '/callback/ws/endpoint') {
        if (!authorized(req)) { refused(res); return }
        const uppercase = params.AppID === 'cli_a1' && params.AppSecret === 'sec'
          && params.appId === undefined && params.appSecret === undefined
        if (!uppercase) { json(res, { code: 10003, msg: 'invalid param' }); return }
        json(res, { code: 0, msg: 'success', data: { URL: wss.url, ClientConfig: { PingInterval: 90, ReconnectInterval: 90 } } })
        return
      }
      if (req.url.startsWith('/open-apis/im/v1/messages')) {
        if (!authorized(req)) { refused(res); return }
        json(res, { code: 0, data: { message_id: 'om_x' } })
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('404 page not found')
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const frame = decodeFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8'))
        frames.push({ ws, frame })
      })
      ws.send(encodeFrame({ SeqID: 1, LogID: 2, service: 100, method: 0, headers: [{ key: 'type', value: 'ping' }], payload: Buffer.from('ping') }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    calls, replies, frames, tokens,
    sockets: wss.sockets,
    push: (ws, frame) => ws.send(encodeFrame(frame)),
    dataFrame: (type, payload, extra = {}) => ({
      SeqID: 9, LogID: 9, service: 100, method: 1,
      headers: [{ key: 'type', value: type }, { key: 'message_id', value: extra.messageId ?? 'fm1' }, ...(extra.headers ?? [])],
      payload: Buffer.from(JSON.stringify(payload)),
    }),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: (...args) => console.error('[im-feishu]', ...args) },
})
const FIELDS = { appId: 'cli_a1', appSecret: 'sec' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

const message = (body) => ({
  header: { event_type: 'im.message.receive_v1' },
  event: {
    sender: { sender_id: { open_id: 'ou_u1' } },
    message: body,
  },
})

test('check asks for a tenant token and names the bot with it', async () => {
  const fake = await fakeFeishu()
  const { account } = await feishu.check(FIELDS, env(fake))
  assert.equal(account.id, 'ou_bot')
  assert.equal(account.name, 'fakebot')
  const token = fake.calls.find(call => call.path === '/open-apis/auth/v3/tenant_access_token/internal')
  assert.equal(token.params.app_id, 'cli_a1')
  // The Bearer token is the token string, not the tenantToken() result object.
  const info = fake.calls.find(call => call.path === '/open-apis/bot/v3/info')
  assert.equal(info.auth, `Bearer ${fake.tokens[0]}`)
  await fake.close()
})

test('the fake refuses the old path, an object token and lowercase fields', async (t) => {
  const fake = await fakeFeishu()
  t.after(() => fake.close())
  const answer = await fetch(`${fake.api}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: 'cli_a1', app_secret: 'sec' }),
  })
  const { tenant_access_token: token } = await answer.json()
  const post = async (path, body, auth) => {
    const response = await fetch(`${fake.api}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth === undefined ? {} : { authorization: auth }) },
      body: JSON.stringify(body),
    })
    return { response, body: await response.json().catch(() => undefined) }
  }
  const oldPath = await post('/open-apis/bot/v2/endpoint', { AppID: 'cli_a1', AppSecret: 'sec' }, `Bearer ${token}`)
  assert.equal(oldPath.response.status, 404)
  const objectToken = await post('/callback/ws/endpoint', { AppID: 'cli_a1', AppSecret: 'sec' }, 'Bearer [object Object]')
  assert.equal(objectToken.body.code, 99991668)
  const lowercase = await post('/callback/ws/endpoint', { appId: 'cli_a1', appSecret: 'sec' }, `Bearer ${token}`)
  assert.equal(lowercase.body.code, 10003)
})

test('a ping gets a pong, a p2p is direct, a group counts only with a mention, data frames are ACKed', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const endpoint = await until(() => fake.calls.find(call => call.path === '/callback/ws/endpoint'))
  assert.equal(endpoint.auth, `Bearer ${fake.tokens[0]}`)
  assert.deepEqual(endpoint.params, { AppID: 'cli_a1', AppSecret: 'sec' })
  // The ping sent on connect gets a pong back.
  await until(() => fake.frames.some(({ frame }) => frame.method === 0 && frame.headers.some(h => h.key === 'type' && h.value === 'pong')))
  fake.push(ws, fake.dataFrame('event', message({ chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_1', message_type: 'text', content: JSON.stringify({ text: 'hello' }) }), { messageId: 'fm1' }))
  fake.push(ws, fake.dataFrame('event', message({ chat_type: 'group', chat_id: 'oc_2', message_id: 'om_2', message_type: 'text', content: JSON.stringify({ text: '@_user_1 ping' }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] }), { messageId: 'fm2' }))
  fake.push(ws, fake.dataFrame('event', message({ chat_type: 'group', chat_id: 'oc_2', message_id: 'om_3', message_type: 'text', content: JSON.stringify({ text: 'noise' }), mentions: [] }), { messageId: 'fm3' }))
  await until(() => messages.length === 3)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[1].text, 'ping')
  assert.equal(messages[2].mentioned, false)
  // Each data frame was ACKed back with the {"code":200} payload.
  await until(() => fake.frames.filter(({ frame }) => frame.method === 1 && frame.headers.some(h => h.key === 'biz_rt')).length === 3)
})

test('a card action reports the button data', async (t) => {
  const fake = await fakeFeishu()
  const actions = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action) }, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.sockets.length === 1)
  fake.push(ws, fake.dataFrame('card', {
    header: { event_type: 'card.action.trigger' },
    event: { action: { value: { v: 'q:q1:0' } }, operator: { open_id: 'ou_u1' }, context: { open_chat_id: 'oc_1' }, message_id: 'om_9' },
  }, { messageId: 'fm9' }))
  await until(() => actions.length === 1)
  assert.equal(actions[0].data, 'q:q1:0')
  assert.equal(actions[0].messageId, 'om_9')
})

test('send posts text and an interactive card, edit patches the message', async (t) => {
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const { messageId } = await handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hello', buttons: [{ data: 'q:q1:0', label: 'yes' }] })
  const post = fake.calls.find(call => call.path.startsWith('/open-apis/im/v1/messages?'))
  assert.ok(post, 'messages POST called')
  assert.equal(post.params.receive_id, 'oc_1')
  assert.equal(post.params.msg_type, 'interactive')
  const card = JSON.parse(post.params.content)
  const action = card.body.elements.at(-1)
  assert.equal(action.tag, 'action')
  assert.equal(action.actions[0].value.v, 'q:q1:0')
  assert.equal(messageId, 'om_x')
  await handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_9', { text: 'done', buttons: [] })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === '/open-apis/im/v1/messages/om_9')
  assert.ok(patch, 'message PATCH called')
})

test('a dropped socket reconnects through a fresh endpoint and a renewed token', async (t) => {
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.filter(call => call.path === '/callback/ws/endpoint').length === 1)
  // Move the clock past the token's expiry, so the next handshake has to renew it.
  const realNow = Date.now
  Date.now = () => realNow() + 7_300_000
  t.after(() => { Date.now = realNow })
  ws.close()
  const endpoint = await until(() => fake.calls.filter(call => call.path === '/callback/ws/endpoint')[1], 160)
  assert.ok(endpoint, 'handshake after the reconnect')
  assert.equal(fake.tokens.length, 2)
  assert.equal(endpoint.auth, `Bearer ${fake.tokens[1]}`)
})

test('a refused handshake reports the code and the message', async (t) => {
  const fake = await fakeFeishu()
  fake.replies['/callback/ws/endpoint'] = { result: { code: 10003, msg: 'invalid param' } }
  const statuses = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => { statuses.push(status) } })
  t.after(() => { handle.stop(); fake.close() })
  const error = await until(() => statuses.find(status => status.state === 'error'))
  assert.ok(error, 'an error status')
  assert.match(error.error, /invalid param/)
  assert.match(error.error, /10003/)
})

test('a network failure at start is retried until the platform answers (#1119)', async (t) => {
  const fake = await fakeFeishu()
  const statuses = []
  const base = env(fake)
  let down = true
  const fetch = async (...args) => {
    if (down) throw new TypeError('fetch failed')
    return base.fetch(...args)
  }
  const handle = feishu.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  down = false
  await until(() => statuses.some(status => status.state === 'ready'), 160)
  assert.ok(fake.calls.some(call => call.path === '/open-apis/auth/v3/tenant_access_token/internal'))
  assert.equal(fake.sockets.length, 1)
})

test('a ws endpoint failure after the token is accepted is retried (#1119)', async (t) => {
  const fake = await fakeFeishu()
  const statuses = []
  const base = env(fake)
  let down = true
  let handshakes = 0
  const fetch = async (url, ...rest) => {
    if (String(url).endsWith('/callback/ws/endpoint')) {
      handshakes += 1
      if (down) throw new TypeError('fetch failed')
    }
    return base.fetch(url, ...rest)
  }
  const handle = feishu.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  // The token and bot identity were accepted first, so this covers the websocket
  // handshake and not a second token failure.
  assert.equal(fake.calls.filter(call => call.path === '/open-apis/auth/v3/tenant_access_token/internal').length, 1)
  assert.ok(fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  assert.equal(fake.sockets.length, 0)
  down = false
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after the retry')
  assert.equal(handshakes, 2)
  assert.equal(fake.sockets.length, 1, 'the retry opened one socket, not one per attempt')
})

test('a socket that cannot be built at the handshake is retried (#1119)', async (t) => {
  const fake = await fakeFeishu()
  const statuses = []
  const base = env(fake)
  let failures = 1
  const WebSocket = function (...args) {
    if (failures > 0) { failures -= 1; throw new TypeError('socket unavailable') }
    return new base.WebSocket(...args)
  }
  const handle = feishu.connect(FIELDS, { ...base, WebSocket }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /could not open a socket/)
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after a new socket')
  assert.equal(fake.sockets.length, 1)
})

const chat = { key: 'oc_1', kind: 'direct' }
const tokenPath = '/open-apis/auth/v3/tenant_access_token/internal'
const connected = async (t, intercept, handlers = {}) => {
  const fake = await fakeFeishu()
  const statuses = []
  const base = env(fake)
  const fetch = (url, init) => intercept(new URL(url).pathname, init) ?? base.fetch(url, init)
  const handle = feishu.connect(FIELDS, { ...base, fetch }, {
    onStatus: next => statuses.push(next), onMessage() {}, onAction() {}, ...handlers,
  })
  t.after(() => { handle.stop(); fake.close() })
  return { fake, statuses, handle }
}

test('concurrent Feishu sends share one refresh', async t => {
  const { fake, handle } = await connected(t, () => undefined)
  assert.ok(await until(() => fake.sockets[0]))
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 7_300_000)
  const sent = await Promise.all([1, 2, 3].map(i => handle.send(chat, { text: String(i) })))
  assert.equal(fake.tokens.length, 2)
  assert.ok(sent.every(reply => reply.messageId === 'om_x'))
})

for (const path of [tokenPath, '/callback/ws/endpoint']) {
  test(`Feishu refuses redirects before forwarding credentials at ${path}`, async t => {
    let redirect
    const { statuses } = await connected(t, (name, init) => {
      if (name !== path) return
      redirect = init.redirect
      return new Response(null, { status: 307 })
    })
    assert.ok(await until(() => statuses.length > 1))
    assert.equal(redirect, 'manual')
    assert.equal(statuses.at(-1).state, 'error')
    assert.match(statuses.at(-1).error, /redirect/)
  })
}

test('a malformed HTTP 200 discovery body retries instead of disabling the connection', async t => {
  let first = true
  const { statuses } = await connected(t, name => {
    if (name !== '/callback/ws/endpoint' || !first) return
    first = false
    return new Response('{')
  })
  assert.ok(await until(() => statuses.length > 1))
  assert.equal(statuses[1].state, 'retrying')
  assert.ok(await until(() => statuses.some(s => s.state === 'ready')))
})

test('a stalled token body times out without making credentials permanent', async () => {
  const fetch = async () => ({
    ok: true, status: 200, json: async () => ({}),
    text: () => new Promise(resolve => setTimeout(() => resolve('{}'), 120)),
  })
  await assert.rejects(feishu.check(FIELDS, { fetch, config: { fetchTimeoutMs: 15 } }), { name: 'TimeoutError' })
})

test('only an ambiguous message POST suppresses retry after a broken response', async t => {
  let status = 200
  const { fake, handle } = await connected(t, name => {
    if (!name.startsWith('/open-apis/im/')) return
    return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')) } }),
      { status, headers: { 'retry-after': '7' } })
  })
  assert.ok(await until(() => fake.sockets[0]))
  await assert.rejects(handle.send(chat, { text: 'once' }), { unknown: true })
  await assert.rejects(handle.edit(chat, 'om_x', { text: 'edit' }), e => !e.unknown)
  status = 429
  await assert.rejects(handle.send(chat, { text: 'later' }), e => !e.unknown && e.retryAfter === 7 && e.status === 429)
  status = 403
  await assert.rejects(handle.send(chat, { text: 'refused' }), { permanent: true, status: 403 })
})

test('stopping aborts a pending Feishu body read and prevents another send', async t => {
  let signal
  const { fake, handle } = await connected(t, (name, init) => {
    if (!name.startsWith('/open-apis/im/')) return
    signal = init.signal
    return { ok: true, status: 200, json: async () => ({}), text: () => new Promise(() => {}) }
  })
  assert.ok(await until(() => fake.sockets[0]))
  const sending = handle.send(chat, { text: 'once' })
  assert.ok(await until(() => signal, 5))
  handle.stop()
  assert.equal(signal.aborted, true)
  await assert.rejects(sending, { unknown: true })
  await assert.rejects(handle.send(chat, { text: 'again' }), { stopped: true })
})

test('a timeout before Feishu sends headers is ambiguous only for delivery', async t => {
  let fail = true
  const { fake, handle } = await connected(t, name => {
    if (!name.startsWith('/open-apis/im/')) return
    if (fail) throw new DOMException('deadline', 'TimeoutError')
    return Response.json({})
  })
  assert.ok(await until(() => fake.sockets[0]))
  await assert.rejects(handle.send(chat, { text: 'once' }), { unknown: true })
  await assert.rejects(handle.edit(chat, 'om_x', { text: 'edit' }), { name: 'TimeoutError' })
  fail = false
  await assert.rejects(handle.send(chat, { text: 'another' }), { unknown: true })
})

const pushMessage = (fake, id, key = 'oc_1', image = false) => {
  const content = JSON.stringify(image ? { image_key: id } : { text: id })
  fake.push(fake.sockets[0], fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: key, message_id: id, message_type: image ? 'image' : 'text', content,
  }), { messageId: id }))
}

test('a slow Feishu image holds its own text and card, never another chat or ACKs', async t => {
  const events = []
  const pending = Promise.withResolvers()
  const { fake } = await connected(t, name => name.includes('/resources/') ? pending.promise : undefined, {
    onMessage: msg => events.push([msg.messageId, msg.images[0]?.mediaType]),
    onAction: action => events.push([action.data]),
  })
  assert.ok(await until(() => fake.sockets[0]))
  pushMessage(fake, 'img', 'oc_1', true)
  pushMessage(fake, 'caption')
  fake.push(fake.sockets[0], fake.dataFrame('card', {
    event: { context: { open_chat_id: 'oc_1' }, action: { value: { v: 'vote' } } },
  }, { messageId: 'card' }))
  pushMessage(fake, 'other', 'oc_2')
  assert.ok(await until(() => events.length > 0 && fake.frames.filter(({ frame }) => frame.method === 1).length === 4))
  assert.deepEqual(events, [['other', undefined]])
  pending.resolve(new Response(Buffer.from([0xff, 0xd8, 0xff, 0x00])))
  assert.ok(await until(() => events.length === 4))
  assert.deepEqual(events.slice(1), [['img', 'image/jpeg'], ['caption', undefined], ['vote']])
})

test('Feishu rejects oversized or unrecognized image data and keeps the queue moving', async t => {
  const events = []
  const { fake } = await connected(t, name => {
    if (name.endsWith('/resources/large')) return new Response('large', { headers: { 'content-length': String(21 * 1024 * 1024) } })
    if (name.endsWith('/resources/broken')) return new Response('not an image')
  }, { onMessage: msg => events.push([msg.messageId, msg.images.length, !!msg.mediaFailed]) })
  assert.ok(await until(() => fake.sockets[0]))
  pushMessage(fake, 'large', 'oc_1', true)
  pushMessage(fake, 'broken', 'oc_1', true)
  pushMessage(fake, 'text')
  assert.ok(await until(() => events.length === 3))
  assert.deepEqual(events, [['large', 0, true], ['broken', 0, true], ['text', 0, false]])
})

test('stopping Feishu cancels an image download and drops its queued follow-up', async t => {
  let download
  const events = []
  const { fake, handle } = await connected(t, (name, init) => {
    if (!name.includes('/resources/')) return
    download = init
    return new Promise((resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason)))
  }, { onMessage: msg => events.push(msg.messageId) })
  assert.ok(await until(() => fake.sockets[0]))
  pushMessage(fake, 'img', 'oc_1', true)
  pushMessage(fake, 'later')
  assert.ok(await until(() => download && fake.frames.filter(({ frame }) => frame.method === 1).length === 2))
  handle.stop()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(download.signal?.aborted, true)
  assert.deepEqual(events, [])
})

test('a receive-only Feishu connection refreshes before downloading an image', async t => {
  let authorization
  const events = []
  const { fake } = await connected(t, (name, init) => {
    if (!name.includes('/resources/')) return
    authorization = init.headers.authorization
    return new Response(Buffer.from('GIF89a'))
  }, { onMessage: msg => events.push(msg) })
  assert.ok(await until(() => fake.sockets[0]))
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 7_300_000)
  pushMessage(fake, 'img', 'oc_1', true)
  assert.ok(await until(() => events.length === 1))
  assert.equal(fake.tokens.length, 2)
  assert.equal(authorization, `Bearer ${fake.tokens[1]}`)
  assert.equal(events[0].images[0].mediaType, 'image/gif')
})

const groupText = (id, mentions, text) => message({
  chat_type: 'group', chat_id: 'oc_group', message_id: id, message_type: 'text',
  mentions, content: JSON.stringify({ text }),
})
const other = { key: '@_user_1', id: { open_id: 'ou_other' }, name: 'Alex' }
const bot = { key: '@_user_2', id: { open_id: 'ou_bot' } }

test('Feishu group mentions follow bot identity, never placeholder position', async t => {
  const messages = []
  const { fake } = await connected(t, () => undefined, { onMessage: msg => messages.push(msg) })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', groupText('one', [other], '@_user_1 stop')))
  fake.push(ws, fake.dataFrame('event', groupText('two', [other, bot], '@_user_2 ask @_user_1')))
  assert.ok(await until(() => messages.length === 2))
  assert.equal(messages[0].mentioned, false)
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[1].text, 'ask @Alex')
})

test('Feishu checks and connections recognize nested bot info', async t => {
  const info = { code: 0, data: { bot: { open_id: 'ou_bot', app_name: 'Nested' } } }
  const messages = []
  const { fake } = await connected(t, path => path.endsWith('/info') ? Response.json(info) : undefined,
    { onMessage: msg => messages.push(msg) })
  const ws = await until(() => fake.sockets[0])
  fake.replies['/open-apis/bot/v3/info'] = { result: info }
  assert.deepEqual((await feishu.check(FIELDS, env(fake))).account, { id: 'ou_bot', name: 'Nested' })
  fake.push(ws, fake.dataFrame('event', groupText('two', [bot], '@_user_2 ping')))
  assert.ok(await until(() => messages[0]))
  assert.equal(messages[0].mentioned, true)
})

test('Feishu ignores unverified mentions and recovers after bot info becomes available', async t => {
  let calls = 0
  const messages = []
  const { fake } = await connected(t, path => {
    if (path.endsWith('/info') && ++calls <= 2) return new Response('{}', { status: 503 })
  }, { onMessage: msg => messages.push(msg) })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', groupText('one', [other], '@_user_1 stop')))
  fake.push(ws, fake.dataFrame('event', groupText('two', [bot], '@_user_2 ping')))
  assert.ok(await until(() => messages.length === 2))
  assert.deepEqual(messages.map(m => m.mentioned), [false, true])
  assert.equal(calls, 3)
})

test('Feishu card actions retain group context across interleaved chats', async t => {
  const actions = []
  const { fake } = await connected(t, () => undefined, { onAction: action => actions.push(action) })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', groupText('one', [bot], '@_user_2 poll')))
  for (const context of [{ open_chat_id: 'oc_group' }, { open_chat_id: 'oc_dm', chat_type: 'p2p' }, { open_chat_id: 'oc_new', chat_type: 'group' }]) {
    fake.push(ws, fake.dataFrame('card', { event: { context, action: { value: { v: 'yes' } } } }))
  }
  assert.ok(await until(() => actions.length === 3))
  assert.deepEqual(Object.fromEntries(actions.map(a => [a.chat.key, a.chat.kind])), { oc_group: 'group', oc_dm: 'direct', oc_new: 'group' })
})

test('Feishu frame IDs preserve all 64 bits and malformed wire fields fail closed', () => {
  const id = 18446744073709551615n
  const roundTrip = decodeFrame(encodeFrame({ SeqID: id, LogID: id - 2n, payload: Buffer.alloc(200_000) }))
  assert.equal(roundTrip.SeqID, id)
  assert.equal(roundTrip.LogID, id - 2n)
  assert.deepEqual(decodeFrame(Buffer.from([42, 3, 10, 1, 97])).headers, [{ key: 'a', value: '' }])
  for (const bad of [[8, 128], [42, 2, 10, 5], [66, 7, 97], [8, ...Array(10).fill(128), 0]]) {
    assert.throws(() => decodeFrame(Buffer.from(bad)), RangeError)
  }
})

async function frameSocket(t) {
  const sockets = []
  const messages = []
  const statuses = []
  class Socket extends EventTarget {
    readyState = 1
    constructor() {
      super()
      sockets.push(this)
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
    send() {}
    push(payload, id = 'id', seq, sum = 2, type = 'event') {
      const headers = [{ key: 'type', value: type }, { key: 'message_id', value: id }]
      if (seq !== undefined) headers.push({ key: 'sum', value: String(sum) }, { key: 'seq', value: String(seq) })
      const data = encodeFrame({ method: 1, headers, payload })
      this.dispatchEvent(new MessageEvent('message', { data }))
    }
  }
  const handle = feishu.connect(FIELDS, {
    WebSocket: Socket,
    fetch: async () => Response.json({ tenant_access_token: 'test', data: { URL: 'ws://localhost/' } }),
  }, {
    onStatus: status => statuses.push(status.state),
    onMessage: msg => messages.push(msg.text),
    onAction: () => messages.push('action'),
  })
  t.after(() => handle.stop())
  const socket = await until(() => sockets[0])
  return { socket, sockets, messages, statuses, handle }
}

const eventBytes = text => Buffer.from(JSON.stringify(message({
  chat_type: 'p2p', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text }),
})))

test('Feishu dispatch requires a successful ACK on the current socket', async t => {
  const { socket, sockets, messages, statuses } = await frameSocket(t)
  socket.readyState = 2
  socket.push(eventBytes('unconfirmed'))
  socket.push(eventBytes('unconfirmed'), 'card', undefined, 1, 'card')
  socket.readyState = 1
  socket.send = () => { throw new Error('closed') }
  socket.push(eventBytes('failed'))
  assert.ok(statuses.includes('retrying'))
  const next = await until(() => sockets[1])
  assert.ok(next)
  socket.send = () => {}
  socket.readyState = 1
  socket.push(eventBytes('late'))
  next.push(eventBytes('confirmed'))
  assert.ok(await until(() => messages.length > 0))
  assert.deepEqual(messages, ['confirmed'])
})

test('Feishu isolates fragments by socket and type and rejects invalid sequences', async t => {
  const { socket, sockets, messages } = await frameSocket(t)
  const data = eventBytes('split')
  for (const [id, seq, sum] of [['', 0, 2], ['mixed', 0, 2], ['count', 0, 3], ['invalid', '0x0', 2]]) {
    socket.push(data, id, seq, sum)
    socket.push(Buffer.alloc(0), id, id === 'mixed' ? 2 : 1)
  }
  socket.push(data, 'type', 0)
  socket.push(Buffer.alloc(0), 'type', 1, 2, 'card')
  socket.push(data, 'old', 0)
  socket.close()
  const next = await until(() => sockets[1])
  assert.ok(next)
  next.push(Buffer.alloc(0), 'old', 1)
  next.push(data.subarray(5), 'new', 2)
  next.push(data.subarray(0, 5), 'new', 1)
  next.push(eventBytes('empty tail'), 'zero', 0)
  next.push(undefined, 'zero', 1)
  assert.ok(await until(() => messages.length >= 2))
  assert.deepEqual(messages, ['split', 'empty tail'])
})

test('Feishu completing a fragment frees space before evicting unrelated messages', async t => {
  const { socket, messages } = await frameSocket(t)
  const bytes = 4 * 1024 * 1024
  const block = Buffer.alloc(bytes, 32)
  const text = eventBytes('kept')
  socket.push(text, 'oldest', 0)
  socket.push(block, 'pad1', 0)
  socket.push(block, 'pad2', 0)
  socket.push(block.subarray(text.length + 1), 'pad3', 0)
  socket.push(Buffer.from(' '), 'last', 0)
  socket.push(eventBytes('done'), 'last', 1)
  socket.push(Buffer.alloc(0), 'oldest', 1)
  socket.push(block, 'oversize', 0)
  socket.push(eventBytes('too big'), 'oversize', 1)
  socket.push(eventBytes('end'))
  assert.ok(await until(() => messages.includes('end')))
  assert.deepEqual(messages, ['done', 'kept', 'end'])
})

test('stopping Feishu closes the active socket and ignores late frames', async t => {
  const { socket, handle, messages } = await frameSocket(t)
  handle.stop()
  assert.equal(socket.readyState, 3)
  socket.push(eventBytes('stopped'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(messages, [])
})
