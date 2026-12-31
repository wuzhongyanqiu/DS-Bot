// Both ends recognize the same links. Code, remote URLs, UNC paths, line
// anchors other than #Lx-Ly and traversal are never file references.
const SKIP = /^(?: {0,3})(?:```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}(?:```|~~~)[ \t]*\r?$|(?![\s\S]))|(`+)[^\n]*?\1/gm
const LINK = /(!?)\[([^\]\r\n]*)\]\(\s*(<[^<>\r\n]+>|(?:\\[()]|\([^()\r\n]*\)|[^()\\\r\n])+?)\s*\)/g
const IMAGES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
export const imageType = name => Object.hasOwn(IMAGES, name.split('.').at(-1).toLowerCase()) ? IMAGES[name.split('.').at(-1).toLowerCase()] : undefined

function destination(raw, relative) {
  const path = raw.trim().replace(/[ \t]+(?:"[^"]*"|'[^']*')$/, '').replace(/^<(.+)>$/, '$1')
    .replace(/^file:\/\/(?:localhost)?(?=\/)/i, '').replace(/\\([()])/g, '$1').replace(/#L[1-9]\d*(?:-L[1-9]\d*)?$/, '')
  const absolute = /^(?:\/(?!\/)|[a-z]:\/)/i.test(path)
  if (!absolute && !relative) return
  let decoded
  try { decoded = decodeURIComponent(path) } catch { return }
  if (!absolute) {
    if (/^(?:[~/]|[a-z][a-z\d+.-]*:)/i.test(decoded) || decoded.includes(':')) return
    decoded = decoded.replace(/^\.\//, '')
    if (decoded.startsWith('/')) return
  }
  if (/[\\?#<>]/.test(decoded) || decoded.includes('//') || decoded.split('/').some(s => s === '..' || s === '.')) return
  if ([...decoded].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return
  return decoded
}

// Relative links require a verified workspace and the retained reply. Other
// clients continue to receive absolute links only.
export function chatLinks(text, { relative = false } = {}) {
  if (!text?.includes('](')) return []
  const links = []
  const parse = (body, base) => {
    for (const m of body.matchAll(LINK)) {
      const path = destination(m[3], relative)
      const name = path?.split('/').at(-1)
      if (!name || name.startsWith('.') || path.length > 4096) continue
      links.push({ path, name, label: m[2] || name, image: imageType(name), start: base + m.index, end: base + m.index + m[0].length })
    }
  }
  let at = 0
  for (const code of text.matchAll(SKIP)) {
    parse(text.slice(at, code.index), at)
    at = code.index + code[0].length
  }
  parse(text.slice(at), at)
  return links
}
