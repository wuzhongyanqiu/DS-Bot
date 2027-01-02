// Feishu / Lark: the long connection speaks protobuf pbbp2 frames — control
// pings answered with pong, data frames ACKed by sending the frame back with a
// {"code":200} payload and a biz_rt header; split payloads reassemble by
// sum/seq. p2p messages are direct; a group message counts when the bot's
// open_id is in its mentions. Sends go through the OpenAPI with a tenant
// access token: interactive cards with a markdown element and buttons, edited
// by PATCH. The tiny protobuf codec below implements only this frame shape.
// Protocol ported from @larksuiteoapi/node-sdk (MIT, see NOTICE).
import { chunkMarkdown } from '../format.js'
import { createChatQueue, detectImageMediaType, fetchTimeoutOf, fetchWithDeadline, IMAGE_LIMIT, MEDIA_TIMEOUT_MS, readCappedBytes, readJson } from './media.js'
import { retryDelay, retryWait } from './retry.js'

const TEXT_LIMIT = 4000
const botInfo = me => me?.bot ?? me?.data?.bot ?? me?.data ?? me

const apiBase = (env, fields) => String(env.config?.api ?? (fields.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn')).replace(/\/+$/, '')

// ---- pbbp2.Frame codec (protobuf wire format, only this message) ----------
// Frame: SeqID u64=1, LogID u64=2, service i32=3, method i32=4,
// headers repeated Header=5, payload_encoding string=6, payload_type
// string=7, payload bytes=8, LogIDNew string=9. Header: key string=1, value
// string=2. Wire types: 0 varint, 2 length-delimited.
const uvarint = (value) => {
  let v = BigInt(value)
  const bytes = []
  while (v > 127n) { bytes.push(Number(v & 127n) | 128); v >>= 7n }
  bytes.push(Number(v))
  return bytes
}
const field = (number, wire, bytes) => {
  const tag = Buffer.from(uvarint((number << 3) | wire))
  if (wire === 0) return Buffer.concat([tag, Buffer.from(uvarint(bytes))])
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '')
  return Buffer.concat([tag, Buffer.from(uvarint(body.length)), body])
}
const encodeHeader = ({ key, value }) => Buffer.concat([field(1, 2, key), field(2, 2, value)])
export const encodeFrame = (frame) => {
  const out = []
  if (frame.SeqID !== undefined) out.push(field(1, 0, frame.SeqID))
  if (frame.LogID !== undefined) out.push(field(2, 0, frame.LogID))
  if (frame.service !== undefined) out.push(field(3, 0, frame.service))
  if (frame.method !== undefined) out.push(field(4, 0, frame.method))
  for (const header of frame.headers ?? []) out.push(field(5, 2, encodeHeader(header)))
  if (frame.payloadEncoding !== undefined) out.push(field(6, 2, frame.payloadEncoding))
  if (frame.payloadType !== undefined) out.push(field(7, 2, frame.payloadType))
  if (frame.payload !== undefined) out.push(field(8, 2, frame.payload))
  if (frame.LogIDNew !== undefined) out.push(field(9, 2, frame.LogIDNew))
  return Buffer.concat(out)
}

function readFields(buffer, visit) {
  let at = 0
  const varint = () => {
    let value = 0n
    for (let shift = 0n; shift <= 63n && at < buffer.length; shift += 7n) {
      const byte = buffer[at++]
      if (shift === 63n && byte > 1) break
      value |= BigInt(byte & 127) << shift
      if (!(byte & 128)) return value
    }
    throw new RangeError('Invalid protobuf varint')
  }
  const take = length => {
    if (length > buffer.length - at) throw new RangeError('Truncated protobuf field')
    const start = at
    at += length
    return buffer.subarray(start, at)
  }
  while (at < buffer.length) {
    const tag = Number(varint())
    if (tag < 8 || tag > 0xffffffff) throw new RangeError('Invalid protobuf tag')
    const wire = tag & 7
    if (wire === 0) visit(tag >>> 3, varint())
    else if (wire === 2) visit(tag >>> 3, take(Number(varint())))
    else if (wire === 1 || wire === 5) take(wire === 1 ? 8 : 4)
    else throw new RangeError('Unsupported protobuf wire type')
  }
}

export const decodeFrame = buffer => {
  const frame = { headers: [] }
  readFields(buffer, (number, value) => {
    if (typeof value === 'bigint') {
      // The ACK echoes both unsigned IDs, including values above MAX_SAFE_INTEGER.
      if (number === 1) frame.SeqID = value
      else if (number === 2) frame.LogID = value
      else if (number === 3) frame.service = Number(value)
      else if (number === 4) frame.method = Number(value)
    } else if (number === 5) {
      const header = { key: '', value: '' }
      readFields(value, (key, bytes) => {
        if (typeof bytes === 'bigint') return
        if (key === 1) header.key = bytes.toString('utf8')
        if (key === 2) header.value = bytes.toString('utf8')
      })
      frame.headers.push(header)
    } else if (number === 6) frame.payloadEncoding = value.toString('utf8')
    else if (number === 7) frame.payloadType = value.toString('utf8')
    else if (number === 8) frame.payload = Buffer.from(value)
    else if (number === 9) frame.LogIDNew = value.toString('utf8')
  })
  return frame
}

const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024
const decimal = value => /^\d+$/.test(value?.trim()) ? Number(value) : NaN

function fragmentReader() {
  const parts = new Map()
  let total = 0
  const remove = id => {
    const entry = parts.get(id)
    if (!entry) return
    total -= entry.bytes
    parts.delete(id)
    return entry
  }
  return (frame, type) => {
    const header = key => frame.headers.find(h => h.key === key)?.value
    const id = header('message_id')
    const sum = decimal(header('sum') ?? '1')
    const payload = frame.payload ?? Buffer.alloc(0)
    const now = Date.now()
    // Take the previous entry out of the budget before replacing or completing it.
    const prior = remove(id)
    if (sum === 1) return payload
    const seq = decimal(header('seq'))
    if (!id || !(sum >= 2 && sum <= 128 && seq >= 0 && seq <= sum)) return
    const held = prior && now - prior.at < 30_000 ? prior : { type, sum, bytes: 0, received: new Map() }
    if (held.type !== type || held.sum !== sum) return
    const chunks = held.received
    held.bytes += payload.length - (chunks.get(seq)?.length ?? 0)
    if (held.bytes > MAX_MESSAGE_BYTES) return
    chunks.set(seq, payload)
    // Either 0..sum-1 or 1..sum, never a mixture of the two.
    if (chunks.has(0) && chunks.has(sum)) return
    if (chunks.size === sum) {
      const start = chunks.has(0) ? 0 : 1
      return Buffer.concat(Array.from({ length: sum }, (_, i) => chunks.get(start + i)))
    }
    for (const [oldest, entry] of parts) {
      if (now - entry.at < 30_000 && parts.size < 500 && total + held.bytes <= MAX_BUFFERED_BYTES) break
      remove(oldest)
    }
    held.at = now
    parts.set(id, held)
    total += held.bytes
  }
}

export default {
  id: 'feishu',

  async check(fields, env) {
    const { token } = await tenantToken(fields, env)
    const me = await api(env, apiBase(env, fields), token, '/open-apis/bot/v3/info', { method: 'GET' })
    const bot = botInfo(me)
    return { account: { id: String(bot?.open_id ?? bot?.app_id ?? fields.appId), name: bot?.app_name ?? String(fields.appId) } }
  },

  connect(fields, env, handlers) {
    const stopping = new AbortController()
    const { signal } = stopping
    const appId = String(fields.appId ?? '').trim()
    const appSecret = String(fields.appSecret ?? '').trim()
    let stopped = false
    let socket
    let generation = 0
    let reconnectTimer
    let cached
    let refreshing
    let botOpenId = ''
    let identifying
    const chatKinds = new Map()

    // Opening the socket and sending to different chats can race the same expiry.
    const freshToken = async () => {
      if (stopped) throw Object.assign(new Error('Feishu connection stopped'), { stopped: true })
      if (!cached || Date.now() >= cached.expiresAt - 30_000) {
        refreshing ??= tenantToken(fields, env, signal)
          .then(got => { cached = got })
          .finally(() => { refreshing = undefined })
        await refreshing
      }
      signal.throwIfAborted()
      return cached.token
    }

    const rest = async (path, { method = 'POST', body, delivery } = {}) =>
      api(env, apiBase(env, fields), await freshToken(), path, { method, body, signal, delivery })

    const identify = async () => {
      identifying ??= rest('/open-apis/bot/v3/info', { method: 'GET' })
        .then(me => { botOpenId = String(botInfo(me)?.open_id ?? '') })
        .catch(() => {}) // Direct chat remains available. Retry on the next group mention.
        .finally(() => { identifying = undefined })
      await identifying
    }

    const inOrder = createChatQueue()
    const dispatch = async (type, payload) => {
      if (stopped) return
      if (type === 'event' && payload.header?.event_type === 'im.message.receive_v1') {
        const event = payload.event ?? {}
        const message = event.message ?? {}
        if (message.message_type === 'system') return
        const direct = message.chat_type === 'p2p'
        const chatId = String(message.chat_id ?? '')
        const kind = direct ? 'direct' : 'group'
        if (chatId) {
          chatKinds.delete(chatId)
          chatKinds.set(chatId, kind)
          if (chatKinds.size > 500) chatKinds.delete(chatKinds.keys().next().value)
        }
        const mentions = Array.isArray(message.mentions) ? message.mentions : []
        if (!direct && !botOpenId && mentions.length) await identify()
        if (stopped) return
        // Placeholder numbers only identify positions in this message.
        const isBot = m => botOpenId !== '' && m?.id?.open_id === botOpenId
        const mentioned = !direct && mentions.some(isBot)
        const names = new Map(mentions.map(m => [m?.key, !isBot(m) && m?.name ? `@${m.name}` : '']))
        const content = safeJson(message.content) ?? {}
        const text = String(content.text ?? '').replace(/@_user_\d+/g, key => names.get(key) ?? '').trim()
        const images = []
        if (message.message_type === 'image') {
          const bytes = content.image_key && message.message_id
            ? await freshToken().then(token => imageBytes(env, apiBase(env, fields), token, message.message_id, content.image_key, signal)).catch(() => undefined)
            : undefined
          if (stopped) return
          const mediaType = detectImageMediaType(bytes)
          if (mediaType) images.push({ mediaType, data: bytes.toString('base64') })
        }
        const sender = event.sender?.sender_id?.open_id ?? event.sender?.user_id ?? ''
        await handlers.onMessage({
          chat: { key: chatId, kind, title: chatId },
          sender: { id: String(sender), name: String(sender) },
          text, images, files: [],
          ...(message.message_type === 'image' && !images.length ? { mediaFailed: true } : {}),
          mentioned, messageId: String(message.message_id ?? ''),
        })
      }
      if (type === 'card' || payload.header?.event_type === 'card.action.trigger') {
        const event = payload.event ?? {}
        const action = event.action ?? event.actions?.[0] ?? {}
        const data = action.value ?? action.action_data?.value ?? action.action_data ?? {}
        const key = String(event.context?.open_chat_id ?? event.message?.chat_id ?? '')
        const typeHint = event.context?.chat_type ?? event.message?.chat_type
        const kind = chatKinds.get(key) ?? (typeHint && typeHint !== 'p2p' ? 'group' : 'direct')
        await handlers.onAction({
          chat: { key, kind, title: '' },
          sender: { id: String(event.operator?.open_id ?? event.user_id ?? ''), name: '' },
          data: String(typeof data === 'object' ? (data.v ?? JSON.stringify(data)) : data),
          messageId: String(event.message_id ?? event.context?.open_message_id ?? ''),
        })
      }
    }

    let openFailures = 0
    const open = async () => {
      const gen = generation
      let url
      try {
        const body = await rest('/callback/ws/endpoint', { body: { AppID: appId, AppSecret: appSecret } })
        if (stopped || generation !== gen) return
        url = body.data?.URL
        if (!url) throw Object.assign(new Error(body.msg ?? 'Feishu returned no gateway URL'), { permanent: true })
        openFailures = 0
      } catch (error) {
        if (stopped || generation !== gen) return
        if (error?.permanent === true) {
          handlers.onStatus({ state: 'error', error: error.message })
          return
        }
        // The handshake is retried, also when this is the first one: a connection
        // started before the network is up is not over (#1119).
        handlers.onStatus({ state: 'retrying', error: error.message })
        clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => { if (!stopped) void open() }, retryDelay(openFailures))
        reconnectTimer.unref?.()
        openFailures += 1
        return
      }
      try {
        socket = new env.WebSocket(url)
        socket.binaryType = 'arraybuffer'
      } catch (error) {
        if (stopped || generation !== gen) return
        handlers.onStatus({ state: 'retrying', error: `Feishu could not open a socket: ${error?.message ?? error}` })
        clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => { if (!stopped) void open() }, retryDelay(openFailures))
        reconnectTimer.unref?.()
        openFailures += 1
        return
      }
      const target = socket
      const current = () => !stopped && generation === gen && socket === target
      const reconnect = error => {
        if (!current()) return
        generation += 1
        socket = undefined
        handlers.onStatus(error ? { state: 'retrying', error } : { state: 'connecting' })
        reconnectTimer = setTimeout(() => { if (!stopped) void open() }, 2000)
        reconnectTimer.unref?.()
        try { if (target.readyState !== 3) target.close(4000, 'Reconnect') } catch { /* already closed */ }
      }
      const reply = frame => {
        if (!current() || target.readyState !== 1) return false
        try {
          target.send(encodeFrame(frame))
          return current()
        } catch {
          reconnect('Feishu could not send a frame')
          return false
        }
      }
      // Fragments and ACKs belong to this socket only.
      const readPayload = fragmentReader()
      target.addEventListener('message', (event) => {
        if (!current()) return
        let frame
        try { frame = decodeFrame(Buffer.from(event.data)) } catch { return }
        const type = frame.headers.find(h => h.key === 'type')?.value
        if (frame.method === 0 && type === 'ping') {
          reply({
            ...frame, payload: Buffer.from('pong'),
            headers: frame.headers.map(h => h.key === 'type' ? { key: 'type', value: 'pong' } : h),
          })
          return
        }
        if (frame.method === 1 && type === 'reconnect') { reconnect(); return }
        if (frame.method !== 1 || (type !== 'event' && type !== 'card')) return
        // Never dispatch or buffer an unconfirmed frame. The gateway can retry it.
        if (!reply({
          ...frame,
          headers: [...frame.headers.filter(h => h.key !== 'biz_rt'), { key: 'biz_rt', value: '0' }],
          payload: Buffer.from(JSON.stringify({ code: 200, headers: {}, data: '' })),
          payloadType: 'json',
        })) return
        const bytes = readPayload(frame, type)
        if (!bytes) return
        let payload
        try { payload = JSON.parse(bytes.toString('utf8')) } catch {
          env.log?.warn?.('ds-bot im: invalid Feishu event JSON')
          return
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
        const key = String(payload.event?.context?.open_chat_id ?? payload.event?.message?.chat_id ?? '')
        const run = () => dispatch(type, payload)
        void (key ? inOrder(key, run) : run())
          .catch(error => env.log?.warn?.('ds-bot im: feishu event failed: %s', error?.message ?? error))
      })
      target.addEventListener('open', () => {
        if (!current()) return
        openFailures = 0
        handlers.onStatus({ state: 'ready' })
      })
      target.addEventListener('close', () => reconnect())
      target.addEventListener('error', () => {})
    }

    handlers.onStatus({ state: 'connecting' })
    // The tenant token is fetched until it arrives: a connection started before the
    // network is up must connect once it is (#1119).
    void (async () => {
      let attempt = 0
      while (!stopped) {
        try {
          await freshToken()
          await identify()
          break
        } catch (error) {
          if (stopped) return
          if (error?.permanent === true) {
            handlers.onStatus({ state: 'error', error: error.message })
            return
          }
          handlers.onStatus({ state: 'retrying', error: error.message })
          await retryWait(retryDelay(attempt))
          attempt += 1
        }
      }
      if (!stopped) await open()
    })()

    const card = (text, buttons) => JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: text },
          ...(buttons?.length > 0 ? [{
            tag: 'action',
            actions: buttons.slice(0, 5).map(button => ({
              tag: 'button', type: 'primary',
              text: { tag: 'plain_text', content: button.label.slice(0, 20) },
              value: { v: button.data },
            })),
          }] : []),
        ],
      },
    })

    return {
      send: async (chat, { text, buttons }) => {
        const chunks = chunkMarkdown(String(text ?? ''), TEXT_LIMIT)
        let messageId
        for (const [index, chunk] of chunks.entries()) {
          const interactive = buttons !== undefined && index === chunks.length - 1
          const sent = await rest('/open-apis/im/v1/messages?receive_id_type=chat_id', {
            delivery: true,
            body: {
              receive_id: chat.key,
              msg_type: interactive ? 'interactive' : 'text',
              content: interactive ? card(chunk, buttons) : JSON.stringify({ text: chunk }),
            },
          })
          messageId = String(sent?.data?.message_id ?? messageId ?? '')
        }
        return { messageId }
      },
      edit: async (chat, messageId, { text, buttons }) => {
        await rest(`/open-apis/im/v1/messages/${messageId}`, {
          method: 'PATCH',
          body: { msg_type: 'interactive', content: card(toMarkdown(text).slice(0, TEXT_LIMIT), buttons) },
        })
      },
      stop: () => {
        stopped = true
        stopping.abort()
        generation += 1
        clearTimeout(reconnectTimer)
        try { socket?.close(1000, 'stop') } catch { /* not open */ }
        socket = undefined
      },
    }
  },
}

const safeJson = (text) => { try { return JSON.parse(text ?? '{}') } catch { return {} } }
const toMarkdown = text => String(text ?? '')

function refusal(response, body) {
  const reason = body?.msg ?? `Feishu answered ${response.status}`
  const error = new Error(body?.code === undefined ? reason : `${reason} (code ${body.code})`)
  error.status = response.status
  error.permanent = response.status >= 400 && response.status < 500 && response.status !== 429
  const hint = response.headers?.get?.('retry-after')?.trim()
  if (!error.permanent && hint) {
    const seconds = Number.isFinite(Number(hint)) ? Number(hint) : (Date.parse(hint) - Date.now()) / 1000
    if (seconds > 0 && seconds * 1000 <= 2_147_483_647) error.retryAfter = seconds
  }
  return error
}

// Once a message POST may have succeeded, replay could put it in the chat twice.
// A refusal remains a refusal even if its error body never finishes.
async function request(env, url, init, delivery = false) {
  try {
    return await fetchWithDeadline(env.fetch, url, { ...init, redirect: 'manual' }, async (response, signal) => {
      if (response.status >= 300 && response.status < 400) {
        throw Object.assign(new Error('Feishu returned an unexpected redirect'), { status: response.status, permanent: true })
      }
      let value
      try {
        const parsed = await readJson(response, { allowInvalid: true, signal })
        value = parsed.value
        if (!parsed.ok || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Feishu response')
      } catch (cause) {
        if (!response.ok) throw Object.assign(refusal(response), { cause })
        if (delivery) throw Object.assign(new Error('Feishu send outcome unknown', { cause }), { unknown: true })
        throw cause
      }
      if (!response.ok) throw refusal(response, value)
      return value
    }, fetchTimeoutOf(env))
  } catch (error) {
    if (delivery && !init.signal?.aborted && ['TimeoutError', 'AbortError'].includes(error?.name)) {
      throw Object.assign(new Error('Feishu send timed out', { cause: error }), { unknown: true })
    }
    throw error
  }
}

async function tenantToken(fields, env, signal) {
  const body = await request(env, `${apiBase(env, fields)}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: String(fields.appId ?? '').trim(), app_secret: String(fields.appSecret ?? '').trim() }),
  })
  if (!body.tenant_access_token) throw Object.assign(new Error(body.msg ?? 'Feishu refused these credentials'), { permanent: true })
  const expire = Number(body.expire ?? 7200)
  return { token: body.tenant_access_token, expiresAt: Date.now() + Math.max(60, (Number.isFinite(expire) ? expire : 7200) - 300) * 1000 }
}

async function api(env, base, token, path, { method = 'GET', body, signal, delivery } = {}) {
  const json = await request(env, `${base}${path}`, {
    method, signal,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, delivery)
  if (delivery && json.code === undefined && !json.data?.message_id) {
    throw Object.assign(new Error('Feishu did not confirm delivery'), { unknown: true })
  }
  if (json.code !== undefined && json.code !== 0) {
    const error = new Error(`${json.msg ?? 'Feishu refused the request'} (code ${json.code})`)
    error.permanent = path === '/callback/ws/endpoint'
    throw error
  }
  return json
}

async function imageBytes(env, base, token, messageId, key, signal) {
  const url = `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=image`
  return fetchWithDeadline(env.fetch, url, {
    headers: { authorization: `Bearer ${token}` }, signal, redirect: 'manual',
  }, async response => {
    if (!response.ok) return undefined
    return (await readCappedBytes(response, IMAGE_LIMIT)).bytes
  }, fetchTimeoutOf(env, MEDIA_TIMEOUT_MS))
}
