import { sessionPage } from './dsh-compat.js'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { chatLinks, imageType } from '../shared/chat-files.js'
import { HISTORY_TIMEOUT_MS, SOURCE_KIND } from './constants.js'
import { within } from './folders.js'
import { approvedRealDirectory, rootedPath } from './safe-file.js'
import { readDeliveryBytes } from './im/review-files.js'
import { CHAT_EXTENSIONS as extensions } from './im/outbound-images.js'
import { detectImageMediaType } from './im/platforms/media.js'

const MAX = 32 * 1024 * 1024
// The phone relay caps the entire encrypted message at 4 MiB. Every non-final
// chunk has a multiple of three bytes so clients can join the base64 strings.
const CHUNK = 1536 * 1024
const digest = data => createHash('sha256').update(data).digest('hex')
const linkedId = (id, path) => 'link:' + digest(JSON.stringify([id, path]))
const missing = () => Object.assign(new Error('This file is not available in this chat.'), { code: 'bot/not-found' })
const supported = name => extensions.has(extname(name).toLowerCase())

export function chatRefs(item, sessionId) {
  // Earlier apps pass the whole attachment back without a separate session.
  if (item.files) item.files = item.files.map(file => ({ ...file, sessionId }))
  if (item.file) item.file = { ...item.file, sessionId }
  if (item.whole?.file) item.whole = { ...item.whole, file: { ...item.whole.file, sessionId } }
  if (item.kind !== 'bot' && item.kind !== 'post') return item
  for (const link of chatLinks(item.text)) {
    if (!supported(link.name)) continue
    const ref = { name: link.name, href: link.path, attachmentId: linkedId(sessionId, link.path), sessionId }
    const key = link.image ? 'imageRefs' : 'files'
    if (item[key]?.some(other => other.attachmentId === ref.attachmentId)) continue
    const refs = item[key] ??= []
    refs.push(link.image ? { ...ref, mime: link.image } : ref)
  }
  return item
}

export function fileRefs(content, sessionId) {
  const files = content.filter(b => b?.type === 'file' && b.attachment?.attachmentId)
    .map(({ attachment: a }) => ({ name: a.name, bytes: a.bytes, attachmentId: a.attachmentId, sessionId }))
  return files.length ? { files } : {}
}

async function readLinked(rt, scope, link) {
  if (!supported(link.name)) throw missing()
  const target = resolve(link.path)
  // Desktop screenshots are shareable only as explicitly linked images in a
  // private reply. Neither a desktop subtree nor an arbitrary file is a root.
  const desktop = join(homedir(), 'Desktop')
  const roots = [rt.workDirOf(scope)]
  if (!rt.isPrivate?.(scope.botId)) roots.push(rt.teamFolder())
  if (!scope.roomId && !rt.isPrivate?.(scope.botId) && link.image && dirname(target) === desktop) roots.push(desktop)
  for (const root of new Set(roots.filter(Boolean))) {
    if (dirname(root) === root || root === homedir() || !within(target, root)) continue
    if (relative(root, target).split(sep).some(piece => /^(?:settings|keychain|service[-_]?account)(?:[._-]|$)/i.test(piece))) throw missing()
    // macOS reports its system temporary directory through /var or /tmp.
    // Canonicalize that system alias alone, never an arbitrary ancestor.
    const alias = process.platform === 'darwin' && root.match(/^\/(var|tmp)\//)?.[1]
    const canonical = alias && await realpath('/' + alias) === '/private/' + alias ? '/private' + root : root
    const real = await approvedRealDirectory(canonical)
    if (!real) throw missing()
    const disk = rootedPath(target, root, real)
    if (!disk || await rt.privateClash?.(disk, { except: scope.botId })) throw missing()
    const bytes = await readDeliveryBytes(rt, real, disk, extensions, MAX)
    if (link.image && detectImageMediaType(bytes) !== link.image) throw missing()
    if (/\.(?:json|svg|html?|txt|csv|tsv|md|markdown)$/i.test(link.name)
      && /(?:api[_-]?key|access[_-]?token|authorization|private[_-]?key|client[_-]?secret|password)\s*['"]?\s*[:=]\s*\S/i.test(bytes.toString('utf8'))) throw missing()
    return bytes
  }
  throw missing()
}

// A private IM card refers to the exact public reply that issued it. A
// matching path in an earlier session or another turn cannot authorize it.
export async function readReplyLink(rt, botId, sessionId, seq, path, root) {
  if (!Number.isSafeInteger(seq) || rt.chatOwners.get(sessionId) !== botId || rt.chatOf(botId) !== sessionId ||
    rt.isPrivate(botId) || rt.botOf(botId)?.isolation) throw missing()
  const page = await sessionPage(rt.ctx.sessionController, {
    address: { kind: 'session', sessionId }, throughSeq: seq, maxMessages: 1,
  }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
  const event = page.records.find(row => row.event.seq === seq)?.event
  if (event?.type !== 'assistant/message') throw missing()
  for (const item of rt.displayItems(sessionId, [event])) {
    if (item.kind !== 'bot') continue
    const link = chatLinks(item.text, { relative: !!root }).find(found => (root ? resolve(root, found.path) : resolve(found.path)) === path)
    if (link) return readLinked(rt, { botId }, { ...link, path })
  }
  throw missing()
}

async function storedBytes(ctx, block, signal) {
  const attachments = ctx.get('attachments')
  if (block.type === 'image') return Buffer.from((await attachments.readImage(block.attachment, signal)).data)
  const chunks = []
  let size = 0
  for await (const chunk of attachments.readFileStream(block.attachment, signal)) {
    size += chunk.byteLength
    if (size > MAX) throw missing()
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

// Never open a client-supplied path or trust a client-supplied attachment
// object. Resolve the selector against retained, visible messages first.
export async function readChatFile(rt, body, roomItems) {
  const { sessionId, attachmentId, link } = body
  if (typeof sessionId !== 'string' || !sessionId || (!attachmentId && !link)
    || (attachmentId && link) || (attachmentId && typeof attachmentId !== 'string') || (link && typeof link !== 'string')) throw missing()
  const past = rt.pastOwners.get(sessionId)
  const room = rt.roomOf(sessionId) ?? rt.roomOf(past?.roomId)
  const botId = room ? undefined : rt.chatOwners.get(sessionId) ?? past?.botId
  if ((!botId && !room) || (botId && rt.botOf(botId)?.isolation)) throw missing()
  const scope = { botId, roomId: room?.id }
  const ids = rt.partsOf(botId, room?.id).map(part => part.sessionId).reverse()
  if (!ids.length) throw missing()
  const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
  for (const id of ids) {
    signal.throwIfAborted()
    let beforeSeq
    do {
      const page = await sessionPage(rt.ctx.sessionController, { address: { kind: 'session', sessionId: id }, ...(beforeSeq !== undefined ? { beforeSeq } : {}), maxMessages: 250 }, signal)
      const events = page.records.map(record => record.event)
      if (link || attachmentId?.startsWith('link:')) {
        const items = room
          ? roomItems(events, range => rt.groupRows(room.id, range.from, range.to, range.anchor)).items
          : rt.displayItems(id, events)
        for (const item of items) {
          if (item.kind !== 'bot' && item.kind !== 'post') continue
          for (const found of chatLinks(item.text)) {
            if (link ? found.path !== link : linkedId(id, found.path) !== attachmentId) continue
            return { name: found.name, bytes: await readLinked(rt, scope, found) }
          }
        }
      } else {
        for (const { type, data } of events) {
          const source = data?.source
          const user = type === 'user/message' && (source?.kind === 'user' || (source?.kind === SOURCE_KIND && source.role === 'post'))
          const bot = type === 'assistant/message' && !(rt.state.exchangeTurns[id] ?? []).includes(data.turn)
          if (!user && !bot) continue
          for (const block of (user ? data.content : data.message?.content) ?? []) {
            if (!['file', 'image'].includes(block.type) || block.attachment?.attachmentId !== attachmentId) continue
            return { mime: block.type === 'image' ? block.attachment.mediaType : undefined, name: basename(block.attachment.name || 'attachment'), bytes: await storedBytes(rt.ctx, block, signal) }
          }
        }
      }
      const next = events[0]?.seq
      if (!page.hasMore || !Number.isInteger(next) || next >= beforeSeq) break
      beforeSeq = next
    } while (!signal.aborted)
  }
  throw missing()
}

export async function chatFile(rt, body, roomItems) {
  try {
    const { name, bytes, mime } = await readChatFile(rt, body, roomItems)
    const offset = body.offset ?? 0
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length || bytes.length > MAX) throw missing()
    const hash = digest(bytes)
    if (offset && hash !== body.hash) throw missing()
    const data = bytes.subarray(offset, offset + CHUNK)
    return { name, mime: imageType(name) ?? (/^image\/(png|jpeg|gif|webp)$/.test(mime) ? mime : 'application/octet-stream'), size: bytes.length, hash,
      data: data.toString('base64'), next: offset + data.length < bytes.length ? offset + data.length : null }
  } catch { throw missing() }
}
