import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { test } from 'node:test'
import wecom from '../src/host/im/platforms/wecom.js'
import { fakeWsServer } from './fake-ws.js'

// A fake WeCom stream: aibot_subscribe gets an errcode 0 reply, callbacks get
// pushed frames, aibot_send_msg answers through pending req_ids. Like the real
// gateway it only takes the root path and matches Connection / Upgrade in their
// exact case, so a lowercase handshake gets a 404.
async function fakeWecom({ rejectStatus, subscribeReply } = {}) {
  const packets = []
  const upgrades = []
  const wss = await fakeWsServer({
    checkUpgrade(req) {
      const pairs = []
      for (let at = 0; at < req.rawHeaders.length; at += 2) pairs.push([req.rawHeaders[at], req.rawHeaders[at + 1]])
      const header = name => pairs.filter(([key]) => key === name).map(([, value]) => value).join(',')
      upgrades.push({ url: req.url, header })
      // The real gateway answers 403 outside the root path.
      if (req.url !== '/') return 403
      if (rejectStatus !== undefined) return rejectStatus
      return header('Connection') === 'Upgrade' && header('Upgrade') === 'websocket' ? undefined : 404
    },
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, ...(subscribeReply ?? { errcode: 0, errmsg: 'ok' }) }))
        }
        if (packet.cmd === 'aibot_send_msg') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
        }
      })
    },
  })
  return {
    url: wss.url,
    upgrades,
    packets,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => wss.close(),
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  config: { gateway: fake.url },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: (...args) => console.error('[im-wecom]', ...args) },
})
const FIELDS = { botId: 'bot-1', secret: 'sec-1' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

test('check opens the gateway root with one standard upgrade handshake', async () => {
  const fake = await fakeWecom()
  const { account } = await wecom.check(FIELDS, env(fake))
  assert.deepEqual(account, { id: 'bot-1', name: 'bot-1' })
  assert.equal(fake.upgrades.length, 1)
  assert.equal(fake.upgrades[0].url, '/')
  assert.equal(fake.upgrades[0].header('Connection'), 'Upgrade')
  assert.equal(fake.upgrades[0].header('Upgrade'), 'websocket')
  assert.ok(fake.packets.some(packet => packet.cmd === 'aibot_subscribe' && packet.body.secret === 'sec-1'))
  await fake.close()
})

test('check reports the gateway status when the handshake is refused', async () => {
  const fake = await fakeWecom({ rejectStatus: 403 })
  await assert.rejects(() => wecom.check(FIELDS, env(fake)), /403/)
  await fake.close()
})

test('check reports the business reason when the subscription is refused', async () => {
  const fake = await fakeWecom({ subscribeReply: { errcode: 60111, errmsg: 'invalid bot' } })
  await assert.rejects(() => wecom.check(FIELDS, env(fake)), /invalid bot/)
  await fake.close()
})

test('connect opens the gateway root with one standard upgrade handshake and goes ready', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  assert.equal(fake.upgrades.length, 1)
  assert.equal(fake.upgrades[0].url, '/')
  assert.equal(fake.upgrades[0].header('Connection'), 'Upgrade')
  assert.equal(fake.upgrades[0].header('Upgrade'), 'websocket')
  const subscribe = fake.packets.find(packet => packet.cmd === 'aibot_subscribe')
  assert.equal(subscribe.body.bot_id, 'bot-1')
  assert.equal(subscribe.body.secret, 'sec-1')
})

test('connect reports the gateway status when the handshake is refused', async (t) => {
  const fake = await fakeWecom({ rejectStatus: 403 })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error' && /403/.test(status.error)))
})

test('connect reports the business reason when the subscription is refused', async (t) => {
  const fake = await fakeWecom({ subscribeReply: { errcode: 60111, errmsg: 'invalid bot' } })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error' && status.error === 'invalid bot'))
})

test('a single chat is direct, a template-card event reports the action', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: async action => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-1' }, body: { msgid: 'm1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  fake.push(ws, { cmd: 'aibot_event_callback', headers: { req_id: 'req-2' }, body: { msgid: 'm2', chattype: 'single', from: { userid: 'u1' }, event: { event_type: 'template_card_event', template_card_event: { event_key: 'q:q1:0', userid: 'u1' } } } })
  await until(() => messages.length === 1 && actions.length === 1)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[0].chat.key, 'u1')
  assert.equal(actions[0].data, 'q:q1:0')
})

test('a send replies through the callback req_id, and after that window aibot_send_msg', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-9' }, body: { msgid: 'm1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'))
  const respond = fake.packets.find(packet => packet.cmd === 'aibot_respond_msg')
  assert.ok(respond, 'responded through the callback')
  assert.equal(respond.headers.req_id, 'req-9')
  assert.equal(respond.body.msgtype, 'markdown')
})

test('a dropped socket reconnects and subscribes again', async (t) => {
  const fake = await fakeWecom()
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  ws.close()
  await until(() => fake.sockets.length === 2)
  await until(() => fake.packets.filter(packet => packet.cmd === 'aibot_subscribe').length === 2)
})

async function inbound(t, overrides = {}) {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, { ...env(fake), ...overrides }, {
    onMessage: message => messages.push(message),
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await fake.close() })
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws)
  return async (body) => {
    const index = messages.length
    fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'fixture' }, body: {
      msgid: String(index), chattype: 'single', from: { userid: 'u1' }, ...body,
    } })
    const message = await until(() => messages[index])
    assert.ok(message)
    return message
  }
}

const mediaUrl = 'https://fixture.invalid/voice?signature=private-fixture'
const mediaKey = Buffer.alloc(32, 7)
const encrypted = (audio, block = 32) => {
  const pad = block - audio.length % block
  const cipher = createCipheriv('aes-256-cbc', mediaKey, mediaKey.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(Buffer.concat([audio, Buffer.alloc(pad, pad)])), cipher.final()])
}
const media = { url: mediaUrl, aeskey: mediaKey.toString('base64') }

test('voice prefers the server transcript and logs field names only', async (t) => {
  const debug = []
  const receive = await inbound(t, {
    fetch: async () => assert.fail('transcribed voice should not download audio'),
    log: { debug: (...args) => debug.push(args) },
  })
  const primary = await receive({ msgtype: 'voice', voice: {
    ...media, content: '  企微转写  ', text: 'secondary', recognition: 'tertiary',
  } })
  assert.equal(primary.text, '企微转写')
  assert.deepEqual(primary.files, [])
  assert.deepEqual(debug[0].slice(1), ['voice', 'url,aeskey,content,text,recognition'])
  assert.doesNotMatch(JSON.stringify(debug), /private-fixture|企微转写|BwcH/)
  assert.equal((await receive({ msgtype: 'voice', voice: { content: ' ', text: '备用转写' } })).text, '备用转写')
  assert.equal((await receive({ msgtype: 'voice', voice: { recognition: '识别文本' } })).text, '识别文本')
})

test('encrypted voice delivers the exact decrypted bytes with a nonempty message', async (t) => {
  const audio = Buffer.from('OggSsample')
  const receive = await inbound(t, { fetch: async url => {
    assert.equal(url, mediaUrl)
    return new Response(encrypted(audio))
  } })
  const message = await receive({ msgtype: 'voice', voice: media })
  assert.match(message.text, /audio is attached/)
  assert.deepEqual(message.files, [{ name: 'wecom-voice.ogg', data: audio }])
})

test('WAV voice uses an available transcriber and retains audio if it fails', async (t) => {
  const wav = Buffer.from('RIFF0000WAVEfixture')
  let available = true
  const receive = await inbound(t, {
    fetch: async () => new Response(encrypted(wav)),
    transcribeVoice: async bytes => {
      assert.deepEqual(bytes, wav)
      if (!available) throw new Error(mediaUrl)
      return '  本地转写  '
    },
  })
  const first = await receive({ msgtype: 'voice', voice: media })
  assert.equal(first.text, '本地转写')
  assert.deepEqual(first.files, [])
  available = false
  const fallback = await receive({ msgtype: 'voice', voice: media })
  assert.match(fallback.text, /audio is attached/)
  assert.deepEqual(fallback.files, [{ name: 'wecom-voice.wav', data: wav }])
})

test('missing, media-ID-only and corrupted voice callbacks still deliver clear text', async (t) => {
  const warnings = []
  const receive = await inbound(t, {
    fetch: async () => new Response(Buffer.alloc(16)),
    log: { warn: (...args) => warnings.push(args) },
  })
  for (const voice of [undefined, {}, { media_id: 'opaque-fixture-id' }, media]) {
    const message = await receive({ msgtype: 'voice', voice })
    assert.match(message.text, voice?.media_id ? /media ID without a download link/ : /no transcript or playable audio/)
    assert.deepEqual(message.files, [])
    assert.doesNotMatch(message.text, /opaque-fixture-id|private-fixture/)
  }
  assert.deepEqual(warnings, [])
})

test('mixed, quoted and stand-alone image messages retain text and attachments', async (t) => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9])
  // Also exercise ordinary 16-byte PKCS#7 from existing image callbacks.
  const receive = await inbound(t, { fetch: async () => new Response(encrypted(image, 16)) })
  const mixed = await receive({ msgtype: 'mixed', chattype: 'group', chatid: 'grp', mixed: { msg_item: [
    { msgtype: 'text', text: { content: '第一段' } },
    { msgtype: 'image', image: media },
    { msgtype: 'voice', voice: { content: '语音段' } },
    { msgtype: 'text', text: { content: '第二段' } },
  ] } })
  assert.equal(mixed.mentioned, true)
  assert.equal(mixed.text, '第一段\n语音段\n第二段')
  assert.deepEqual(mixed.images, [{ mediaType: 'image/jpeg', data: image.toString('base64') }])
  const reply = await receive({ msgtype: 'text', text: { content: '引用后回复' },
    quote: { msgtype: 'mixed', mixed: { msg_item: [
      { msgtype: 'voice', voice: { content: '引用的语音' } }, { msgtype: 'image', image: media },
    ] } },
  })
  assert.equal(reply.text, '引用后回复\n[Quoted WeCom message]\n引用的语音')
  assert.deepEqual(reply.images, mixed.images)
  assert.deepEqual((await receive({ msgtype: 'image', image: media })).images, mixed.images)
})
