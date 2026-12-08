const FENCE = /^(?: {0,3})(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*\r?$|(?![\s\S]))/gm
const INLINE = /\\[^\r\n]|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|(?<!!)(\[(?:\\.|\[[^[\]\r\n]*\]|[^[\]\\\r\n])+\])\([ \t]*((?:\\[()]|\([^()\r\n]*\)|[^()\\\r\n])*)\)/g
const FILE_URL = /^file:\/\/(?:localhost)?(?=\/)/i
const ABSOLUTE = /^(?:\/|[a-z]:\/)/i
const TITLE = /[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*')$/

function normalizeLink(link, _code, label, destination) {
  if (destination === undefined) return link
  const value = destination.trimEnd().replace(TITLE, '')
  const angled = value.startsWith('<') && value.endsWith('>')
  const path = angled ? value.slice(1, -1) : value
  const fileUrl = /^file:/i.test(path)
  if (!fileUrl && !ABSOLUTE.test(path)) return link
  const localPath = path.replace(FILE_URL, '').replace(/\\([()])/g, '$1')
  const address = fileUrl ? localPath.replace(/^\/(?=[a-z]:\/)/i, '') : localPath
  const filename = address.split('#', 1)[0]
  let decoded
  try { decoded = decodeURIComponent(filename) } catch { return `${label}()` }
  // oxlint-disable-next-line eslint/no-control-regex -- File destinations cannot contain control characters.
  if (!ABSOLUTE.test(address) || /^\/{2}/.test(decoded) || /[\\\x00-\x1f\x7f]/.test(decoded) || filename.includes('?')) return `${label}()`
  if (!fileUrl && (angled || !/ /.test(path))) return link
  return `${label}(<${address.replace(/[ <>]/g, encodeURIComponent)}>)`
}

// DSH already renders absolute paths as native file buttons. Convert file URLs and
// bare paths with spaces before Markdown parsing can discard those destinations.
export function normalizeLocalFileLinks(text) {
  let cursor = 0
  let result = ''
  for (const fence of text.matchAll(FENCE)) {
    result += text.slice(cursor, fence.index).replace(INLINE, normalizeLink) + fence[0]
    cursor = fence.index + fence[0].length
  }
  return result + text.slice(cursor).replace(INLINE, normalizeLink)
}
