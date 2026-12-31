import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { chatLinks } from '../../shared/chat-files.js'
import { within } from '../folders.js'
import { looksSecret } from '../memory-entries.js'
import { detectImageMediaType } from './platforms/media.js'
import { cleanLocalTarget } from '../local-targets.js'
import { approvedRealDirectory, openFileWithinRoot, drainFileHandle } from '../safe-file.js'
import { extractLocalMarkdownFiles, extractLocalMarkdownImages, CHAT_EXTENSIONS, FILE_EXTENSIONS, MAX_OUTBOUND_FILE_BYTES, MAX_OUTBOUND_FILES } from './outbound-images.js'

const run = promisify(execFile)
const digest = data => createHash('sha256').update(data).digest('hex')
const excluded = /(^|[/\\])(?:\.|node_modules(?:[/\\]|$)|(?:id_rsa|id_ed25519|auth|credentials?|secrets?|passwords?|cookies?|tokens?|private[-_]?key|config)(?:[._-]|$))|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|[.](?:pem|p12|pfx|key|kdbx|crt|env|db|sqlite)$/i
const source = /\.(?:[cm]?[jt]sx?|py|rb|rs|go|java|kt|swift|h|cpp|c|vue|svelte|css|scss|html?|md|txt|sql|sh)$/i
// Stored credentials are scrubbed by the host. Unregistered credentials in a
// patch or a user prompt should not ride a preview line either.
export function reviewText(rt, value) {
  return rt.redactSecrets(value).split('\n').map(line => looksSecret(line) ||
    /(?:api[_-]?key|access[_-]?token|authorization|private[_-]?key|client[_-]?secret)\s*['"]?\s*[:=]\s*\S/i.test(line) ? '[…]' : line).join('\n')
}

// Files are capabilities tied to a particular answer, never paths supplied by a phone.
export async function reviewRoot(rt, folder) {
  if (!folder || dirname(folder) === folder || resolve(folder) === homedir()) return
  const root = await approvedRealDirectory(folder)
  if (root && !await rt.inData(root)) return root
}

// Local chat links reuse these checks, with their own allowed extensions.
export async function readDeliveryBytes(rt, root, path, extensions = FILE_EXTENSIONS, limit = MAX_OUTBOUND_FILE_BYTES) {
  if (path === root || !within(path, root) || excluded.test(relative(root, path)) || !extensions.has(extname(path).toLowerCase())) throw new Error('Unavailable')
  // A workspace can contain other independent projects. Don't descend into
  // a second checkout, even for a Markdown link that looks like a deliverable.
  const { handle, stat } = await openFileWithinRoot(root, path)
  try {
    for (let dir = dirname(path); dir !== root; dir = dirname(dir)) {
      if (!within(dir, root) || await lstat(resolve(dir, '.git')).then(() => true, error => error.code !== 'ENOENT')) throw new Error('Unavailable')
    }
    if (stat.nlink !== 1 || !stat.size || await rt.inData(path)) throw new Error('Unavailable')
    const data = await drainFileHandle(handle, stat, limit)
    if (/\.(?:txt|csv|tsv|md|markdown|html?|tex|rtf|svg|json)$/i.test(path)) {
      const text = data.toString('utf8')
      if (rt.redactSecrets(text) !== text || /-----BEGIN [^\n]*PRIVATE KEY-----/.test(text)) throw new Error('Unavailable')
    }
    return data
  } finally {
    await handle.close()
  }
}

export function reviewLinks(body) {
  return [...extractLocalMarkdownImages(body), ...extractLocalMarkdownFiles(body, CHAT_EXTENSIONS)].sort((a, b) => a.start - b.start)
}

export async function collectFiles(rt, task, body, seq) {
  const links = reviewLinks(body)
  const choices = new Map(chatLinks(body, { relative: true }).map(link => [link.start, link]))
  const files = task.files
  const start = files.length
  let recognized = 0
  for (const link of links.slice(0, MAX_OUTBOUND_FILES)) {
    if (!task.root || files.length >= MAX_OUTBOUND_FILES) break
    try {
      const path = resolve(task.root, cleanLocalTarget(link.path))
      if (files.some(file => file.path === path && file.seq === seq)) { recognized++; continue }
      const explicit = choices.get(link.start)
      const outside = !within(path, task.root)
      const direct = task.mirror || outside || !FILE_EXTENSIONS.has(extname(path).toLowerCase())
      if (direct && (!task.readLink || !explicit || resolve(task.root, explicit.path) !== path || explicit.end !== link.end)) continue
      // An off-workspace link must also pass the private chat's own image
      // policy. Never treat an absolute path as a new delivery root.
      if (outside && (!explicit.image || dirname(path) !== resolve(homedir(), 'Desktop'))) continue
      const data = direct ? await task.readLink(path, seq) : await readDeliveryBytes(rt, task.root, path)
      const hash = digest(data)
      if (files.some(file => file.path === path && file.hash === hash)) { recognized++; continue }
      const name = basename(path)
      if (name.length > 160 || task.total + data.length > MAX_OUTBOUND_FILE_BYTES) continue
      task.total += data.length
      recognized++
      files.push({ path, name, direct, seq, size: data.length, hash, image: /\.(?:jpe?g|png)$/i.test(name) && data.length <= 2 * 1024 * 1024 && ['image/jpeg', 'image/png'].includes(detectImageMediaType(data)) })
    } catch { /* Never reveal which other local paths exist. */ }
  }
  for (const link of links.reverse()) {
    const label = link.alt && !/[\\/]/.test(link.alt) ? link.alt : '📎'
    body = body.slice(0, link.start) + label + body.slice(link.end)
  }
  return { text: reviewText(rt, body), added: files.length - start, blocked: links.length - recognized }
}

export async function readDelivery(rt, task, index) {
  const file = task.files[index]
  if (!file || !Number.isSafeInteger(index)) throw new Error('Unavailable')
  const data = file.direct ? await task.readLink(file.path, file.seq) : await readDeliveryBytes(rt, task.root, file.path)
  if (digest(data) !== file.hash) throw new Error('File changed')
  return { name: file.name, data, image: file.image }
}

// Don't traverse parent repositories or print full patches for a shared team folder.
async function git(root, args) {
  const { stdout } = await run('git', ['--no-pager', '--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
    cwd: root, timeout: 2500, maxBuffer: 256 * 1024, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: dirname(root) },
  })
  return stdout
}
const names = async (root, base) => (await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', base, '--'])).split('\0').filter(Boolean)

export async function beginDiff(root) {
  if (!root) return
  const dotGit = await lstat(resolve(root, '.git')).catch(() => undefined)
  if (!(dotGit?.isDirectory() || dotGit?.isFile()) || (await git(root, ['rev-parse', '--show-toplevel'])).trim() !== root) return
  const base = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim()
  if (!/^[\da-f]{40,64}$/.test(base)) return
  const prior = new Set(await names(root, base))
  for (const name of (await git(root, ['ls-files', '-z', '-o', '--exclude-standard'])).split('\0')) if (name) prior.add(name)
  return { base, prior }
}

export async function finishDiff(rt, { root, baseline }) {
  if (!baseline || await reviewRoot(rt, root) !== root) return
  const changed = await names(root, baseline.base)
  const paths = changed.filter(name => !baseline.prior.has(name) && source.test(name) && !excluded.test(name) && name.length < 240).slice(0, 20)
  const patch = paths.length ? await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--unified=2', baseline.base, '--', ...paths]) : ''
  const text = reviewText(rt, patch)
  return { paths, skipped: changed.length - paths.length, patch: text.slice(0, 48000), truncated: text.length > 48000 }
}
