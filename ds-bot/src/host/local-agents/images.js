// Structured image block normalization and per-engine wire conversion for
// local agent CLIs (ACP/Antigravity, Codex app-server, Claude Code stream-json).
import { visibleText } from '../text.js'

// Conservative decoded byte ceiling so oversized images do not break stdio
// JSON-RPC pipes or provider request limits.
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const DATA_URL = /^data:([^;,\s]+);base64,([\s\S]+)$/i
const BASE64_BODY = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export function normalizeMime(raw) {
  if (typeof raw !== 'string') return undefined
  const base = raw.split(';', 1)[0].trim().toLowerCase()
  const canonical = base === 'image/jpg' ? 'image/jpeg' : base
  return ALLOWED_MIMES.has(canonical) ? canonical : undefined
}

export function decodedBase64Bytes(clean) {
  if (typeof clean !== 'string' || clean.length === 0 || clean.length % 4 !== 0) return -1
  if (!BASE64_BODY.test(clean)) return -1
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return (clean.length / 4) * 3 - pad
}

export function hasLiveImage(content) {
  return Array.isArray(content) && content.some(block => block?.type === 'image' && block.offloaded !== true)
}

export function imageLabelOf(block) {
  const name = block?.name ?? block?.attachment?.name
  if (typeof name === 'string' && name.trim() !== '') return `"${name.trim()}"`
  const id = block?.attachment?.attachmentId
  if (typeof id === 'string' && id !== '') {
    const short = id.startsWith('sha256:') ? `sha256:${id.slice('sha256:'.length, 'sha256:'.length + 8)}` : id.slice(0, 16)
    return short
  }
  return ''
}

export function imagePlaceholder(block, reason) {
  const label = imageLabelOf(block)
  const prefix = label === '' ? 'Image' : `Image ${label}`
  return { type: 'text', text: `[${prefix}: ${reason}]` }
}

export function blocksText(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n\n')
    .trim()
}

export function normalizeInlineImage(block, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const rawPayload = typeof block?.data === 'string' ? block.data
    : typeof block?.source?.data === 'string' ? block.source.data
      : typeof block?.url === 'string' ? block.url : undefined
  if (rawPayload === undefined) return { ok: false, reason: 'missing image data' }

  let rawMime = block?.mimeType ?? block?.mediaType ?? block?.mime ?? block?.source?.media_type ?? block?.attachment?.mediaType ?? block?.attachment?.mime ?? block?.attachment?.mimeType
  let rawBase64 = rawPayload.trim()
  const match = DATA_URL.exec(rawBase64)
  if (match !== null) {
    rawMime = match[1]
    rawBase64 = match[2]
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(rawBase64)) {
    return { ok: false, reason: 'unsupported image URI scheme' }
  }

  const mimeType = normalizeMime(rawMime)
  if (mimeType === undefined) return { ok: false, reason: `unsupported image type${rawMime ? ` (${String(rawMime).slice(0, 40)})` : ''}` }

  const clean = rawBase64.replace(/\s+/g, '')
  const bytes = decodedBase64Bytes(clean)
  if (bytes <= 0) return { ok: false, reason: 'invalid base64 image data' }
  if (bytes > maxBytes) return { ok: false, reason: `image exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit` }

  const name = block?.name ?? block?.attachment?.name
  return {
    ok: true,
    block: {
      type: 'image',
      mimeType,
      data: clean,
      ...(typeof name === 'string' && name.trim() !== '' ? { name: name.trim() } : {}),
    },
  }
}

export async function hydrateImageBlock(block, readImage, { signal, maxBytes = MAX_IMAGE_BYTES } = {}) {
  if (block?.offloaded === true) return imagePlaceholder(block, 'omitted from earlier turn')
  if (block?.attachment !== undefined && block.data === undefined && block.url === undefined && block.source?.data === undefined) {
    if (typeof readImage !== 'function') return imagePlaceholder(block, 'attachment store unavailable')
    let stored
    try {
      stored = await readImage(block.attachment, signal)
    } catch {
      return imagePlaceholder(block, 'could not be read')
    }
    if (stored === undefined || stored === null) return imagePlaceholder(block, 'attachment not found')
    const rawMime = stored.ref?.mediaType ?? stored.mediaType ?? stored.mimeType
      ?? block.attachment.mediaType ?? block.attachment.mime ?? block.attachment.mimeType
    const rawData = stored.data
    let data
    if (typeof rawData === 'string') {
      data = rawData
    } else if (rawData instanceof Uint8Array || Buffer.isBuffer(rawData)) {
      if (rawData.byteLength === 0) return imagePlaceholder(block, 'empty image attachment')
      if (rawData.byteLength > maxBytes) return imagePlaceholder(block, `image exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`)
      data = Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('base64')
    } else {
      return imagePlaceholder(block, 'unreadable image attachment')
    }
    const normalized = normalizeInlineImage({
      type: 'image',
      mimeType: rawMime,
      data,
      name: stored.ref?.name ?? block.attachment.name,
      attachment: block.attachment,
    }, { maxBytes })
    return normalized.ok ? normalized.block : imagePlaceholder(block, normalized.reason)
  }

  if (typeof block?.url === 'string' && /^https?:\/\//i.test(block.url.trim())) {
    const name = block?.name ?? block?.attachment?.name
    return {
      type: 'image',
      url: block.url.trim(),
      ...(typeof name === 'string' && name.trim() !== '' ? { name: name.trim() } : {}),
    }
  }

  const normalized = normalizeInlineImage(block, { maxBytes })
  return normalized.ok ? normalized.block : imagePlaceholder(block, normalized.reason)
}

export async function materializeMessageBlocks(content, readImage, options = {}) {
  const out = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      if (visibleText(block.text) !== '') out.push({ type: 'text', text: block.text.trim() })
    } else if (block?.type === 'image') {
      out.push(await hydrateImageBlock(block, readImage, options))
    }
  }
  return out
}

// Merge adjacent text blocks cleanly while keeping image blocks intact.
export function compactBlocks(blocks) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'text') {
      const text = String(block.text ?? '')
      if (text === '') continue
      const prev = out.at(-1)
      if (prev?.type === 'text') prev.text = `${prev.text}\n\n${text}`
      else out.push({ type: 'text', text })
    } else if (block?.type === 'image') {
      out.push(block)
    }
  }
  return out
}

export function toAcpBlocks(blocks, { supportsImage = true, maxBytes = MAX_IMAGE_BYTES } = {}) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'image') {
      if (!supportsImage) {
        out.push(imagePlaceholder(block, 'this agent does not accept image prompts'))
        continue
      }
      const normalized = normalizeInlineImage(block, { maxBytes })
      if (normalized.ok) {
        out.push({ type: 'image', mimeType: normalized.block.mimeType, data: normalized.block.data })
      } else {
        out.push(imagePlaceholder(block, normalized.reason))
      }
      continue
    }
    const text = String(block?.text ?? '')
    if (text !== '') out.push({ type: 'text', text })
  }
  return out
}

export function toCodexInput(blocks, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'image') {
      if (typeof block.url === 'string' && /^https?:\/\//i.test(block.url.trim())) {
        out.push({ type: 'image', url: block.url.trim() })
        continue
      }
      const normalized = normalizeInlineImage(block, { maxBytes })
      if (normalized.ok) {
        out.push({ type: 'image', url: `data:${normalized.block.mimeType};base64,${normalized.block.data}` })
      } else {
        out.push(imagePlaceholder(block, normalized.reason))
      }
      continue
    }
    const text = String(block?.text ?? '')
    if (text !== '') out.push({ type: 'text', text })
  }
  return out
}

export function toClaudeContent(blocks, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'image') {
      const normalized = normalizeInlineImage(block, { maxBytes })
      if (normalized.ok) {
        out.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: normalized.block.mimeType,
            data: normalized.block.data,
          },
        })
      } else {
        out.push(imagePlaceholder(block, normalized.reason))
      }
      continue
    }
    const text = String(block?.text ?? '')
    if (text !== '') out.push({ type: 'text', text })
  }
  return out
}
