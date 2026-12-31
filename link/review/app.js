import { deviceIdFor, generateKeyPair, LINK_PATH, parsePairingUri, randomToken, RelayTransport, RpcClient, SecureTransport } from '../src/index.ts'
import { deleteItemAsync, getItemAsync, setItemAsync } from './storage.web.ts'

const $ = id => document.getElementById(id)
const storage = 'dsbot.wecom.review'
const fragment = new URLSearchParams(location.hash.slice(1))
let pairing = fragment.get('pair')
let selected = fragment.get('task')
history.replaceState(null, '', location.pathname)
const server = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + LINK_PATH
const state = { running: '处理中', ended: '已结束', stopped: '已中断', queued: '排队中' }
const status = task => [
  ({ admission: '提交未确认', error: '执行失败', empty: '已结束，未生成答复' })[task.issue] ?? state[task.status],
  ({ failed: '企微发送失败', unknown: '企微送达未确认' })[task.delivery],
].filter(Boolean).join(' · ')
const when = time => new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
const title = task => task.title || '附件任务'
const text = (id, value) => { $(id).textContent = value }
const error = value => { $('problem').hidden = !value; text('problem', value) }
const el = (name, value = '', cls = '') => {
  const node = document.createElement(name)
  node.textContent = value
  node.className = cls
  return node
}

let client, loading, busy, mediaUrl, retry, prior, download
const rpc = (op, args) => client.rpc('review', { op, ...args })
function clearPreview() {
  download = null
  if (mediaUrl) URL.revokeObjectURL(mediaUrl)
  mediaUrl = null
  $('preview').replaceChildren()
}
function tab(view) {
  for (const button of document.querySelectorAll('[data-view]')) {
    const current = button.dataset.view === view
    button.setAttribute('aria-pressed', String(current))
    $(button.dataset.view).hidden = !current
  }
}
function open(id) {
  selected = id
  prior = null
  $('message').value = ''
  $('detail').hidden = true
  $('home').hidden = !!id
  clearPreview()
  tab('result')
  window.scrollTo(0, 0)
  void refresh()
}
function entry(name, label, extra, click) {
  const button = el('button', '', 'entry')
  const row = el('div', '', 'row')
  row.append(el('span', label), el('small', extra))
  button.append(row, el('div', name))
  button.onclick = click
  return button
}

async function preview(id, file, index) {
  clearPreview()
  const ticket = download = {}
  const parts = []
  const pane = $('preview')
  try {
    for (let offset = 0; offset < file.size;) {
      text('preview', '读取中 ' + Math.floor(offset * 100 / file.size) + '%')
      const { chunk } = await rpc('file', { id, index, offset })
      if (ticket !== download) return
      const data = Uint8Array.from(atob(chunk), c => c.charCodeAt(0))
      if (!data.length || offset + data.length > file.size) throw new Error()
      parts.push(data)
      offset += data.length
    }
    const ext = file.name.split('.').pop().toLowerCase()
    const type = new Map(Object.entries({
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
      mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', pdf: 'application/pdf',
    })).get(ext) ?? 'application/octet-stream'
    const blob = new Blob(parts, { type })
    const link = el('a', '保存到文件 · ' + file.name)
    link.href = mediaUrl = URL.createObjectURL(blob)
    link.download = file.name
    pane.replaceChildren(link)
    if (type.startsWith('image/')) {
      const image = el('img')
      image.alt = file.name
      image.src = mediaUrl
      pane.append(image)
    } else if (type.startsWith('video/')) {
      const movie = el('video')
      movie.controls = movie.playsInline = true
      movie.src = mediaUrl
      pane.append(movie)
    } else if (/^(txt|csv|md|html?|tex)$/.test(ext)) {
      const plain = await blob.slice(0, 64000).text()
      if (ticket === download) pane.append(el('pre', plain + (blob.size > 64000 ? '\n…' : '')))
    }
    pane.scrollIntoView({ block: 'nearest' })
  } catch {
    if (ticket === download) text('preview', '文件已改变或连接中断，请重新取件。')
  }
}

function render(task) {
  $('detail').hidden = false
  $('home').hidden = true
  text('status', status(task))
  text('meta', task.bot + ' · ' + when(task.at))
  text('title', title(task))
  text('steps', task.steps.slice(-4).join(' → '))
  text('tests', task.tests?.length ? '工具报告的测试统计 · ' + task.tests.join(' · ') : '')
  text('answer', task.text || '还没有公开回复。')
  $('previous').hidden = task.current
  $('reply').hidden = !task.current
  $('stop').hidden = task.status !== 'running'
  const diff = task.diff
  text('explain', diff ? '任务期间的已跟踪代码改动 · ' + diff.paths.length + ' 个文件，跳过 ' + diff.skipped + ' 个' + (diff.truncated ? ' · 已截断' : '') : '任务结束后，独立 Git 工作目录的改动会显示在这里。')
  $('patch').replaceChildren(...(diff?.patch || '').split('\n').map(line =>
    el('span', line, line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : '')))
  $('items').replaceChildren(...task.files.map((file, index) =>
    entry(file.name, Math.ceil(file.size / 1024) + ' KB', '查看 ›', () => void preview(task.id, file, index))))
  if (!task.files.length) text('items', '还没有可取的文件。请让 Bot 用 Markdown 链接列出交付物。')
}

async function refresh() {
  if (loading || busy || !client) return
  loading = true
  const id = selected
  const current = client
  try {
    const result = await rpc(id ? 'get' : 'list', { id })
    if (id !== selected || current !== client) return
    const serialized = JSON.stringify(result)
    if (prior === serialized) return
    prior = serialized
    error('')
    if (id) render(result)
    else {
      $('list').replaceChildren(...result.map(task =>
        entry(title(task), task.bot + ' · ' + when(task.at), status(task), () => open(task.id))))
      if (!result.length) text('list', '先在企微单聊里给 Bot 发一条任务。')
    }
  } catch {
    if (current !== client) return
    if (id) {
      selected = null
      prior = null
      clearPreview()
      $('home').hidden = false
      $('detail').hidden = true
    }
    error('无法读取任务，请确认连接和任务是否仍有效。')
  } finally {
    loading = false
    if (id !== selected || current !== client) void refresh()
  }
}

async function act(op) {
  if (busy || !selected || !client) return
  if (op === 'stop' && !confirm('停止这项工作？')) return
  busy = true
  for (const control of $('reply').elements) control.disabled = true
  try {
    if (!await rpc(op, { id: selected, text: $('message').value })) throw new Error()
    open(null)
  } catch {
    error('没有确认操作结果，请先查看企微，避免重复发送。')
  } finally {
    busy = false
    for (const control of $('reply').elements) control.disabled = false
    void refresh()
  }
}

let connecting = false
async function connect() {
  if (client || connecting || document.hidden) return
  connecting = true
  clearTimeout(retry)
  text('network', '正在连接')
  let candidate
  try {
    let record
    let code
    if (pairing) {
      const offer = parsePairingUri(pairing)
      pairing = null
      if (offer.device !== 'browser' || new URL(offer.server).href !== server || deviceIdFor(offer.hostKey) !== offer.hostDeviceId) throw new Error()
      const keys = generateKeyPair()
      record = {
        self: { deviceId: deviceIdFor(keys.publicKey), ...keys }, token: randomToken(),
        host: { deviceId: offer.hostDeviceId, identityKey: offer.hostKey },
      }
      code = offer.code
    } else record = JSON.parse(await getItemAsync(storage))
    if (!record) {
      text('network', '等待配对')
      text('list', '在电脑的 DS Bot 设置里打开「手机」，用 iPhone 相机扫 Safari 验收码。企微内置浏览器和 Safari 的配对分开保存。')
      return
    }
    const { self, host, token } = record
    const wire = new RelayTransport(server, { deviceId: self.deviceId, identityKey: self.publicKey, accessToken: token, targetDeviceId: host.deviceId })
    const secure = new SecureTransport(wire, self, host, { hello: { name: 'Safari · 企微验收', pairingCode: code }, handshakeTimeoutMs: 10000 })
    candidate = new RpcClient(secure, 15000)
    await candidate.connect()
    if (code) await setItemAsync(storage, JSON.stringify(record))
    client = candidate
    client.onClose(() => {
      if (client !== candidate) return
      client = prior = null
      clearPreview()
      $('detail').hidden = true
      $('home').hidden = false
      text('list', '连接已断开，正在重连。')
      text('network', '离线')
      retry = setTimeout(connect, 3000)
    })
    text('network', '已加密连接')
    error('')
    await refresh()
  } catch {
    await candidate?.close().catch(() => {})
    text('network', '未连接')
    error('请检查 Mac 上的服务和私网连接。配对过期或被移除时，请重新扫码。')
  } finally { connecting = false }
}

for (const button of document.querySelectorAll('[data-view]')) button.onclick = () => tab(button.dataset.view)
$('back').onclick = () => open(null)
$('refresh').onclick = () => { prior = null; void (client ? refresh() : connect()) }
$('reply').onsubmit = event => { event.preventDefault(); void act('send') }
$('stop').onclick = () => void act('stop')
$('forget').onclick = async () => {
  if (!confirm('清除此浏览器的配对？请同时在电脑端移除设备。')) return
  await deleteItemAsync(storage)
  location.reload()
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void (client ? refresh() : connect()) })
window.addEventListener('pagehide', () => { clearPreview(); void client?.close() })
setInterval(() => { if (!document.hidden) void refresh() }, 5000)
void connect()
