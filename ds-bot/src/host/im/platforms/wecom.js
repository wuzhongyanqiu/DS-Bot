// WeCom intelligent robot: one long-lived WebSocket, a { cmd, headers: {
// req_id }, body } protocol — aibot_subscribe authenticates, ping heartbeats,
// aibot_msg_callback carries inbound messages answered through
// aibot_respond_msg with the callback's req_id, later messages use
// aibot_send_msg. Template-card buttons come back as aibot_event_callback.
// Encrypted media downloads with its per-link AES-256 key. Markdown.
// Wire details ported from @wecom/aibot-node-sdk (MIT, see NOTICE).
// The gateway takes a WebSocket on its root path only (/wss answers 403) and
// matches Connection / Upgrade case-sensitively, so the socket comes from `ws`:
// Node's built-in WebSocket sends those header names in lowercase.
import { createDecipheriv } from 'node:crypto'
import WebSocket from 'ws'
import { chunkMarkdown } from '../format.js'

const WSS = 'wss://openws.work.weixin.qq.com'
const TEXT_LIMIT = 4000
const MEDIA_LIMIT = 20 * 1024 * 1024

const socketUrl = env => String(env.config?.gateway ?? env.config?.api ?? WSS).replace(/\/+$/, '')
// Keep the cause on screen: a refused handshake reports its HTTP status here.
const socketError = (error) => {
  const code = error?.code ?? error?.cause?.code
  const message = String(error?.message ?? error)
  return code !== undefined && !message.includes(code) ? `${message} (${code})` : message
}

export default {
  id: 'wecom',

  // The subscription itself is the credential check: a bad bot id or secret
  // fails the aibot_subscribe response.
  async check(fields, env) {
    const botId = String(fields.botId ?? '').trim()
    const secret = String(fields.secret ?? '').trim()
    return await new Promise((resolve, reject) => {
      let socket
      let settled = false
      const finish = (error, account) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { socket?.terminate() } catch { /* not open */ }
        if (error === undefined) resolve({ account })
        else reject(error)
      }
      const timer = setTimeout(() => finish(new Error('WeCom did not answer the subscription')), 10_000)
      try { socket = new WebSocket(socketUrl(env)) } catch (error) {
        finish(new Error(`WeCom could not open a socket: ${socketError(error)}`))
        return
      }
      socket.on('open', () => {
        socket.send(JSON.stringify({ cmd: 'aibot_subscribe', headers: { req_id: 'check-1' }, body: { secret, bot_id: botId } }))
      })
      socket.on('message', (data) => {
        let packet
        try { packet = JSON.parse(String(data)) } catch { return }
        if (packet.errcode === undefined) return
        if (packet.errcode === 0) finish(undefined, { id: botId, name: botId })
        else finish(new Error(String(packet.errmsg ?? `WeCom answered ${packet.errcode}`)))
      })
      socket.on('error', error => finish(new Error(`WeCom could not connect: ${socketError(error)}`)))
      socket.on('close', () => {})
    })
  },

  connect(fields, env, handlers) {
    const botId = String(fields.botId ?? '').trim()
    const secret = String(fields.secret ?? '').trim()
    let stopped = false
    let socket
    let generation = 0
    let reconnectTimer
    let pingTimer
    let reqCounter = 0
    // A refusal is kept on the status while the adapter retries.
    let lastError
    const fail = (message) => {
      lastError = message
      handlers.onStatus({ state: 'error', error: message })
    }
    // Passive replies reuse the last callback req_id per chat.
    const lastReqId = new Map()
    const pending = new Map() // req_id → {resolve, reject}

    const nextReqId = () => `r${++reqCounter}`
    const sendFrame = (packet) => { if (socket?.readyState === 1) socket.send(JSON.stringify(packet)) }
    const request = (cmd, body, reqId) => {
      const req_id = reqId ?? nextReqId()
      sendFrame({ cmd, headers: { req_id }, body })
      if (cmd === 'aibot_send_msg') {
        return new Promise((resolve, reject) => {
          pending.set(req_id, { resolve, reject })
          setTimeout(() => {
            if (pending.delete(req_id)) reject(new Error('WeCom did not answer the send'))
          }, 15_000).unref?.()
        })
      }
    }

    const onCallback = async (headers, body) => {
      const key = String(body.chattype === 'single' ? body.from?.userid ?? '' : body.chatid ?? '')
      const direct = body.chattype === 'single'
      // Official group callbacks are mention-triggered and can omit the flag.
      const mentioned = body.chattype === 'group' && body.mention_robot !== false
      if (!direct && !mentioned) return
      lastReqId.set(key, String(headers?.req_id ?? ''))
      const { text, images, files } = await inboundContent(body, env)
      // Reply frames go out with the callback's req_id; a failed reply is
      // logged but the message itself still lands in the core.
      await handlers.onMessage({
        chat: { key, kind: direct ? 'direct' : 'group', title: '' },
        sender: { id: String(body.from?.userid ?? ''), name: String(body.from?.name ?? body.from?.userid ?? '') },
        text, images, files, mentioned,
        messageId: String(body.msgid ?? ''),
      })
    }

    const onEvent = async (headers, body) => {
      if (body.event?.event_type !== 'template_card_event' && body.event_type !== 'template_card_event') return
      const card = body.event?.template_card_event ?? body.template_card_event ?? {}
      const key = String(body.chattype === 'single' ? body.from?.userid ?? '' : body.chatid ?? card.chatid ?? '')
      await handlers.onAction({
        chat: { key, kind: body.chattype === 'single' ? 'direct' : 'group', title: '' },
        sender: { id: String(body.from?.userid ?? card.userid ?? ''), name: '' },
        data: String(card.event_key ?? card.key ?? ''),
        messageId: String(body.msgid ?? ''),
      })
    }

    const open = () => {
      const gen = generation
      try { socket = new WebSocket(socketUrl(env)) } catch (error) {
        fail(`WeCom could not open a socket: ${socketError(error)}`)
        return
      }
      socket.on('open', () => {
        sendFrame({ cmd: 'aibot_subscribe', headers: { req_id: nextReqId() }, body: { secret, bot_id: botId } })
      })
      socket.on('message', (data) => {
        if (stopped || generation !== gen) return
        let packet
        try { packet = JSON.parse(String(data)) } catch { return }
        if (packet.errcode !== undefined) {
          if (packet.errcode !== 0) {
            fail(String(packet.errmsg ?? `WeCom answered ${packet.errcode}`))
            const held = pending.get(packet.headers?.req_id)
            if (held !== undefined) {
              pending.delete(packet.headers?.req_id)
              held.reject(Object.assign(new Error(String(packet.errmsg ?? 'WeCom refused')), { permanent: true }))
            }
            return
          }
          if (packet.headers?.req_id !== undefined && pending.has(packet.headers.req_id)) {
            const held = pending.get(packet.headers.req_id)
            pending.delete(packet.headers.req_id)
            held.resolve(packet.body)
          }
          lastError = undefined
          handlers.onStatus({ state: 'ready', account: { id: botId, name: botId } })
          return
        }
        if (packet.cmd === 'aibot_msg_callback') {
          void onCallback(packet.headers, packet.body ?? {}).catch(() => env.log?.warn?.('ds-bot im: wecom message could not be dispatched'))
        } else if (packet.cmd === 'aibot_event_callback') {
          void onEvent(packet.headers, packet.body ?? {}).catch(error => env.log?.warn?.('ds-bot im: wecom event failed: %s', error?.message ?? error))
        }
      })
      socket.on('close', () => {
        clearTimeout(pingTimer)
        if (stopped || generation !== gen) return
        // A refusal stays on screen until a socket subscribes again.
        if (lastError === undefined) handlers.onStatus({ state: 'connecting' })
        reconnectTimer = setTimeout(() => { if (!stopped) open() }, 2000)
        reconnectTimer.unref?.()
      })
      socket.on('error', (error) => {
        if (stopped || generation !== gen) return
        fail(`WeCom socket failed: ${socketError(error)}`)
      })
      pingTimer = setInterval(() => { if (!stopped && socket?.readyState === 1) sendFrame({ cmd: 'ping', headers: { req_id: nextReqId() } }) }, 30_000)
      pingTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    open()

    return {
      send: async (chat, { text, buttons }) => {
        const chunks = chunkMarkdown(String(text ?? ''), TEXT_LIMIT)
        let messageId
        for (const [index, chunk] of chunks.entries()) {
          const body = { msgtype: 'markdown', markdown: { content: chunk } }
          // Buttons ride a template card on the last chunk.
          if (index === chunks.length - 1 && buttons?.length > 0) {
            body.msgtype = 'template_card'
            body.template_card = {
              card_type: 'text_notice',
              main_title: { title: chunk.slice(0, 100) },
              card_action: { type: 2, url: 'https://work.weixin.qq.com' },
              button_selection: { question_key: 'choice', option_list: buttons.slice(0, 10).map(b => ({ id: b.data, text: b.label.slice(0, 30) })) },
            }
          }
          const reqId = lastReqId.get(chat.key)
          if (reqId !== undefined) {
            sendFrame({ cmd: 'aibot_respond_msg', headers: { req_id: reqId }, body })
            messageId = undefined
          } else {
            const result = await request('aibot_send_msg', { ...body, chatid: chat.kind === 'group' ? chat.key : undefined, userid: chat.kind === 'direct' ? chat.key : undefined })
            messageId = String(result?.msgid ?? messageId ?? '')
          }
        }
        return { messageId }
      },
      stop: () => {
        stopped = true
        generation += 1
        clearTimeout(reconnectTimer)
        clearTimeout(pingTimer)
        for (const held of pending.values()) held.reject(new Error('stopped'))
        pending.clear()
        try { socket?.close(1000, 'stop') } catch { /* not open */ }
      },
    }
  },
}

async function inboundContent(body, env) {
  const images = []
  const files = []
  const texts = []
  const append = async (item, target) => {
    if (item?.msgtype === 'text') {
      const text = String(item.text?.content ?? '').trim()
      if (text !== '') target.push(text)
    } else if (item?.msgtype === 'image') {
      const bytes = await downloadImage(item.image, env).catch(() => undefined)
      if (bytes !== undefined) images.push({ mediaType: 'image/jpeg', data: bytes.toString('base64') })
    } else if (item?.msgtype === 'voice') {
      target.push(await readVoice(item.voice, env, files))
    }
  }
  const appendMessage = async (message, target) => {
    if (message?.msgtype === 'mixed' && Array.isArray(message.mixed?.msg_item)) {
      for (const item of message.mixed.msg_item) await append(item, target)
    } else if (message?.msgtype !== 'mixed') {
      await append(message, target)
    }
  }

  await appendMessage(body, texts)
  // Earlier callbacks can carry a top-level text part alongside another type.
  if (body.msgtype !== 'text' && body.text !== undefined) {
    const text = String(body.text?.content ?? '').trim()
    if (text !== '' && !texts.includes(text)) texts.unshift(text)
  }
  if (body.quote !== undefined) {
    const quoted = []
    const imageCount = images.length
    await appendMessage(body.quote, quoted)
    if (quoted.length > 0 || images.length > imageCount) {
      texts.push(['[Quoted WeCom message]', ...quoted].join('\n'))
    }
  }
  return { text: texts.join('\n'), images, files }
}

async function readVoice(voice, env, files) {
  const keys = Object.keys(voice ?? {}).filter(key => /^[a-z][a-z0-9_]{0,31}$/i.test(key))
  env.log?.debug?.('ds-bot im: wecom inbound msgtype=%s voice fields=%s', 'voice', keys.join(','))
  for (const candidate of [voice?.content, voice?.text, voice?.recognition]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  const bytes = await downloadMedia(voice, env).catch(() => undefined)
  if (bytes === undefined) {
    return typeof voice?.media_id === 'string' && voice.media_id !== '' && !voice.url
      ? '[WeCom voice: the callback supplied a media ID without a download link or transcript. Please resend as text or an audio file.]'
      : '[WeCom voice: no transcript or playable audio was received. Please resend as text or an audio file.]'
  }
  const extension = audioExtension(bytes)
  if (extension === 'wav') {
    const transcript = await Promise.resolve().then(() => env.transcribeVoice?.(bytes)).catch(() => undefined)
    if (typeof transcript === 'string' && transcript.trim() !== '') return transcript.trim()
  }
  files.push({ name: `wecom-voice.${extension}`, data: bytes })
  return '[WeCom voice: a transcript is unavailable. The audio is attached.]'
}

function audioExtension(bytes) {
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'wav'
  if (bytes.toString('ascii', 0, 4) === 'OggS') return 'ogg'
  if (bytes.toString('ascii', 0, 5) === '#!AMR') return 'amr'
  if (bytes.toString('ascii', 0, 4) === 'fLaC') return 'flac'
  if (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'mp3'
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return 'm4a'
  if (bytes.toString('ascii', 0, 10).includes('#!SILK_V3')) return 'silk'
  return 'bin'
}

function downloadImage(image, env) {
  return downloadMedia(image, env)
}

async function downloadMedia(media, env) {
  if (typeof media?.url !== 'string' || typeof media.aeskey !== 'string') return undefined
  const url = new URL(media.url)
  const key = Buffer.from(media.aeskey, 'base64')
  if (url.protocol !== 'https:' || url.username || url.password || key.length !== 32) return undefined
  const response = await env.fetch(url.href, { signal: AbortSignal.timeout(12_000) })
  if (!response.ok) return undefined
  if (Number(response.headers?.get('content-length')) > MEDIA_LIMIT) return undefined
  const chunks = []
  let length = 0
  for await (const chunk of response.body ?? [new Uint8Array(await response.arrayBuffer())]) {
    length += chunk.byteLength
    if (length > MEDIA_LIMIT) return undefined
    chunks.push(chunk)
  }
  if (length === 0 || length % 16 !== 0) return undefined
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  // WeCom media can have PKCS#7 padding up to 32 bytes.
  decipher.setAutoPadding(false)
  const padded = Buffer.concat([decipher.update(Buffer.concat(chunks, length)), decipher.final()])
  const pad = padded.at(-1)
  if (pad < 1 || pad > 32 || pad >= padded.length) return undefined
  const end = padded.length - pad
  return padded.subarray(end).every(byte => byte === pad) ? padded.subarray(0, end) : undefined
}
