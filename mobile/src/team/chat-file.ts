type Part = { name: string; mime: string; data: string; size: number; hash: string; next: number | null }

// The relay carries a bounded base64 chunk per call. A stale hash or a
// missing/repeated chunk must never produce a partial file in the share sheet.
export async function readChatFile(call: (endpoint: string, payload: unknown) => Promise<unknown>, sessionId: string, attachmentId: string) {
  let offset = 0
  let hash: string | undefined
  const pieces: string[] = []
  for (;;) {
    const part = await call('chat-file', { sessionId, attachmentId, offset, hash }) as Part
    if (!part.hash || (hash && hash !== part.hash) || part.data.length % 4 !== 0) throw Error('Invalid attachment')
    hash = part.hash
    const size = part.data.length / 4 * 3 - (part.data.endsWith('==') ? 2 : part.data.endsWith('=') ? 1 : 0)
    if (size < 0 || offset + size > 32 * 1024 * 1024) throw Error('Invalid size')
    offset += size
    pieces.push(part.data)
    if (part.next === null) {
      if (part.size !== offset) throw Error('Incomplete attachment')
      return { data: pieces.join(''), mime: part.mime, name: safeName(part.name) }
    }
    if (size === 0 || part.next !== offset || size % 3) throw Error('Invalid chunk')
  }
}

export const safeName = (name: string) => name.replace(/[^\p{L}\p{M}\p{N}. ()_-]/gu, '_').replace(/^[. ]+/, '') || 'attachment'
