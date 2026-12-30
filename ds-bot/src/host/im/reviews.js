import { randomUUID } from 'node:crypto'
import { chatLinks } from '../../shared/chat-files.js'
import { readReplyLink } from '../chat-files.js'
import { beginDiff, collectFiles, finishDiff, readDelivery, reviewLinks, reviewRoot, reviewText } from './review-files.js'

const LIFE = 24 * 60 * 60 * 1000
const MAX = 32
const command = /^(?:\/(help|review|files|status|diff|file)(?:\s+(\d{1,3}))?|(帮助|验收|文件|进度|改动)\s*(\d{1,3})?)$/i
const aliases = { 帮助: 'help', 验收: 'review', 文件: 'files', 进度: 'status', 改动: 'diff' }
// Match the whole text only. A qualification, another instruction or media
// belongs to the ordinary user-input path.
const statusQuestion = /^(?:怎么样了|现在怎么样了|还在吗|回我一下|卡住了吗|进度怎么样了?|进展如何|到哪一步了|做到哪了|有进展吗|还在跑吗)[？?！!。…]*$/u
const unavailable = () => new Error('Review unavailable')

// Volatile by design. A device receives the same public answer as a paired direct
// chat. It cannot name an arbitrary bot, directory, group, session or local path.
export function createReviews(rt, { connection, resolveTarget, paired, enqueue, language, soleDirect }) {
  const tasks = new Map()
  const active = new Map()
  const owners = new Map()
  const steps = new Map()
  let cached
  const forgetFile = () => {
    clearTimeout(cached?.timer)
    cached = undefined
  }
  const say = (zh, en) => language().startsWith('zh') ? zh : en
  const allowed = target => {
    const bot = rt.botOf(target?.botId)
    return bot && !bot.private && !bot.isolation && !target.roomId
  }
  const valid = task => {
    if (!task || tasks.get(task.id) !== task || Date.now() - task.at > LIFE || rt.readOnly() !== undefined) return false
    const conn = connection(task.connId)
    const chat = conn?.chats?.[task.chat.key]
    if (!chat || chat.kind !== 'direct' || conn.enabled === false || conn.platform !== 'wecom' || !paired(conn, task.sender)) return false
    const target = resolveTarget(conn, chat)
    return allowed(target) && target.botId === task.target.botId && rt.chatOf(target.botId) === task.session &&
      (!task.mirror || soleDirect(conn, task.chat.key, target.botId)) &&
      (rt.workDirOf(target) ?? rt.teamFolder()) === task.folder
  }
  const expire = task => {
    tasks.delete(task.id)
    if (cached?.task === task) forgetFile()
    if (owners.get(task.session) === task) owners.set(task.session, null)
    // Keep a tombstone through turn/end. Revocation must never restore fan-out mid-turn.
    if (active.get(task.session) === task) active.set(task.session, null)
  }
  const sweep = () => {
    for (const task of tasks.values()) if (!valid(task)) expire(task)
  }
  const remove = id => {
    for (const task of tasks.values()) if (task.connId === id) expire(task)
  }
  const queue = (task, job) => {
    if (valid(task)) enqueue(connection(task.connId), task.chat.key, { chat: task.chat, valid: () => valid(task), ...job })
  }
  const url = task => task.mirror ? undefined : rt.reviewUrl?.(task.id)
  const link = task => url(task) ? '\n' + say('用 Safari 查看 ', 'Open in Safari ') + url(task) : ''
  const files = task => task.files.map(({ name }, index) => (index + 1) + '. ' + name).join('\n')
  const buttons = task => task.files.map(file => {
    file.action ??= 'f:' + randomUUID()
    return { data: file.action, label: file.name }
  })
  const label = task => ({
    queued: say('排队中', 'Queued'), running: say('处理中', 'In progress'),
    ended: say('本轮已结束', 'Turn ended'), stopped: say('已中断', 'Interrupted'),
  })[task.status]
  const mine = (t, conn, msg) => msg.chat.kind === 'direct' && t.connId === conn.id &&
    t.chat.key === msg.chat.key && t.sender === msg.sender.id && valid(t)
  const latest = (conn, msg, includeMirrors) => [...tasks.values()].reverse().find(t => (includeMirrors || !t.mirror) && mine(t, conn, msg))
  const canContinue = task => !task.superseded && ![...tasks.values()].some(other => !other.mirror && other !== task && other.session === task.session && other.order > task.order)
  const directAllowed = task => task.chat.key === task.sender && soleDirect(connection(task.connId), task.chat.key, task.target.botId)
  const load = async (task, index) => {
    if (!valid(task)) throw unavailable()
    const file = await readDelivery(rt, task, index).catch(() => { throw unavailable() })
    if (!valid(task)) throw unavailable()
    return file
  }
  const deliver = (task, index) => {
    if (!task.files[index]) {
      queue(task, { text: say('没有这个编号，请发送「文件」查看列表。', 'Send /files for valid numbers.') })
      return
    }
    queue(task, {
      valid: () => valid(task) && (!task.files[index].direct || directAllowed(task)),
      attachment: () => load(task, index),
      failed: unknown => queue(task, { text: unknown
        ? say('没有收到发送回执，请先检查聊天记录，避免重复发送。', 'Delivery uncertain. Check the chat before requesting again.')
        : say('文件已变化、不可用或发送失败，请重新生成后再取。', 'Could not deliver this file. Ask for a fresh copy.') }),
    })
  }

  // A choice is scoped to one file in one answer. Old cards never fall
  // through to the newest task or to a pending approval.
  function pick(conn, msg) {
    for (const task of tasks.values()) {
      const index = task.files.findIndex(file => file.action === msg.data)
      if (index < 0 || !mine(task, conn, msg)) continue
      delete task.files[index].action
      deliver(task, index)
      return true
    }
    return false
  }

  let order = 0
  function create(conn, msg, target, mirror = false) {
    sweep()
    if (tasks.size >= MAX) {
      const prior = [...tasks.values()].find(task => task.mirror)
      if (mirror && !prior) return
      expire(prior ?? tasks.values().next().value)
    }
    const id = randomUUID()
    const task = {
      id, mirror, order: ++order, at: Date.now(), chat: { key: msg.chat.key, kind: 'direct' }, sender: msg.sender.id,
      connId: conn.id, target: { botId: target.botId }, session: rt.chatOf(target.botId),
      status: 'queued', tests: [], title: reviewText(rt, msg.text ?? '').trim().slice(0, 90), text: '', steps: [],
      files: [], total: 0, pending: Promise.resolve(), folder: rt.workDirOf(target) ?? rt.teamFolder(),
    }
    tasks.set(id, task)
    task.readLink = async (path, seq) => {
      if (!valid(task) || !directAllowed(task)) throw unavailable()
      return readReplyLink(rt, task.target.botId, task.session, seq, path)
    }
    return task
  }

  async function start(conn, msg, target, content) {
    if (conn.platform !== 'wecom' || msg.chat.kind !== 'direct' || !allowed(target)) return false
    const first = content[0]
    const control = first?.type === 'text' && /^(?:\/(queue|steer)\s+|(排队|插话)(?:[：:]\s*|\s+))([\s\S]+)$/i.exec(first.text)
    const queueOnly = !!control && (control[1]?.toLowerCase() === 'queue' || control[2] === '排队')
    if (control) content = [{ ...first, text: control[3] }, ...content.slice(1)]
    const task = create(conn, msg, target)
    task.confirmSteer = !!control && !queueOnly
    try {
      task.root = await reviewRoot(rt, task.folder).catch(() => undefined)
      if (task.root && rt.workDirOf(target)) task.baseline = await beginDiff(task.root).catch(() => undefined)
      if (!valid(task)) throw unavailable()
      for (const other of tasks.values()) {
        if (!other.mirror && other !== task && task.root && task.root === other.root && ['queued', 'running'].includes(other.status)) {
          // Concurrent writers cannot be reliably attributed to one request.
          other.baseline = task.baseline = undefined
        }
      }
      await rt.sendUser({ sessionId: target.botId, content, requestId: 'im:wecom:review:' + task.id, queueOnly })
      if (queueOnly && task.status === 'queued') queue(task, { text: say('已按你的选择排队，将在后续回合处理。', 'Queued for a later turn as requested.') })
      return true
    } catch (error) {
      expire(task)
      throw error
    }
  }

  const visible = (task, turn) => valid(task) && directAllowed(task) && turn !== undefined
    && rt.live.get(task.session)?.turn === turn && rt.chatOwners.get(task.session) === task.target.botId
    && !rt.groupOwners.has(task.session) && !(rt.state.exchangeTurns?.[task.session] ?? []).includes(turn)

  function steerResult(id, rpcId, confirmed) {
    const prefix = 'im:wecom:review:'
    if (typeof rpcId !== 'string' || !rpcId.startsWith(prefix)) return
    const task = tasks.get(rpcId.slice(prefix.length))
    if (task?.session !== id || !valid(task) || (confirmed && !task.confirmSteer)) return
    task.confirmSteer = false
    queue(task, { text: confirmed
      ? say('当前 Codex 回合已接收插话，模型可能仍在处理上一步。', 'Codex accepted the input. The model may still be finishing its previous step.')
      : say('插话是否送达尚未确认。为避免重复执行，未自动重发，请先核对结果。', 'Delivery is uncertain. Check the result before resending. No automatic retry.') })
  }

  // Only a contiguous prefix can move ahead of assistant/message. Local files
  // need the persisted sequence for file access, so keep them and all
  // subsequent blocks on the ordinary ordered path.
  function publishAsync(id, index, body) {
    const task = active.get(id)
    const step = steps.get(id)
    if (!step || step.posted.length !== index || !visible(task, step.turn)) return
    if (body.length > 96000 || reviewLinks(body).length || chatLinks(body).length) return
    publish(task, body)
    step.posted.push(body)
  }

  function event(session, event) {
    const id = session.id
    const source = event.data?.source
    if (event.type === 'step/start' && rt.chatOwners.has(id)) {
      steps.set(id, { turn: event.data.turn, step: event.data.step, posted: [] })
    }
    if (event.type === 'assistant/message') {
      const step = steps.get(id)
      steps.delete(id)
      if (step && step.turn === event.data.turn && step.step === event.data.step) return step.posted
    }
    if (['step/end', 'turn/start', 'turn/end', 'assistant/attempt'].includes(event.type)) steps.delete(id)
    if (event.type === 'turn/start' && !active.has(id)) owners.delete(id)
    if (event.type === 'user/message' && source?.kind === 'user') {
      const prev = active.get(id)
      if (prev) prev.status = 'ended'
      active.delete(id)
      const request = String(source.rpcId ?? '')
      const prefix = 'im:wecom:review:'
      const task = request.startsWith(prefix) ? tasks.get(request.slice(prefix.length)) : undefined
      if (request.startsWith(prefix)) {
        if (task?.session !== id || !valid(task)) {
          active.set(id, null)
          owners.set(id, null)
          return
        }
        // A new instruction can be claimed while earlier status replies
        // still await delivery. Keep their scope only for an unbroken owner.
        if (prev?.checks && valid(prev) && prev.connId === task.connId
          && prev.chat.key === task.chat.key && prev.sender === task.sender
          && prev.target.botId === task.target.botId) task.checks = prev.checks
        owners.set(id, task)
        active.set(id, task)
        task.status = 'running'
      } else {
        owners.delete(id)
        for (const entry of tasks.values()) if (entry.session === id) entry.superseded = true
      }
      return
    }
    const task = active.get(id)
    if (!task) {
      if (event.type === 'turn/end') active.delete(id)
      return
    }
    if (event.type === 'tool/call') {
      const name = String(event.data?.name ?? '')
      if (/^[\w.-]{1,64}$/.test(name)) task.steps = [...task.steps.slice(-11), name]
    }
    if (event.type === 'tool/result') {
      task.lastToolAt = Date.now()
      // Extract aggregate test counts only. Command lines, logs, reasoning and
      // environmental details never go to the review device.
      const content = event.data?.message?.content
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type !== 'text' || typeof block.text !== 'string') continue
        for (const line of block.text.slice(-4096).split('\n')) {
          const match = /^(?:# (tests|pass|fail|skipped) (\d{1,7})|((?:\d{1,7} (?:passed|failed|skipped|errors?)(?:, )?)+)(?: in [\d.]+s)?)$/.exec(line.trim())
          if (match) task.tests = [...task.tests.slice(-7), match[3] || match[1] + ' ' + match[2]]
        }
      }
    }
    if (event.type === 'turn/end') {
      active.delete(id)
      task.status = ['aborted', 'error', 'failed'].includes(event.data?.reason?.kind) ? 'stopped' : 'ended'
      task.pending = task.pending.then(async () => {
        if (valid(task)) task.diff = await finishDiff(rt, task)
      }).catch(() => {})
    }
  }

  function publish(task, body, seq) {
    task.lastAnswerAt = Date.now()
    const prepared = task.pending.then(async () => {
      if (task.mirror) task.root = await reviewRoot(rt, task.folder).catch(() => undefined)
      if (!valid(task)) return
      const { text, added } = await collectFiles(rt, task, body.slice(0, 96000), seq)
      task.text = (task.text + '\n' + text).trim().slice(-32000)
      const hint = added ? '\n\n' + files(task) + '\n' + say('选中附件后确认，或回复「文件 1」取第一份。', 'Select a file and confirm, or send /file 1 for the first file.') : ''
      return { text: text + hint + link(task), buttons: added ? buttons(task) : undefined }
    }).catch(() => ({ text: reviewText(rt, body) }))
    task.pending = prepared.then(() => {})
    // Reserve the FIFO slot before any file I/O. A later text reply or a
    // faster second lookup must not overtake the card it refers to.
    queue(task, { prepared })
  }

  function answer(session, body, seq) {
    if (!active.has(session)) return false
    const task = active.get(session)
    if (valid(task)) publish(task, body, seq)
    return true
  }

  // Restarts lose the review owner. A reflected answer can offer its
  // visible files only to an unambiguous, already paired private chat.
  function mirror(conn, chat, botId, session, body, seq) {
    if (conn.platform !== 'wecom' || chat.kind !== 'direct' || rt.chatOf(botId) !== session ||
      !Number.isSafeInteger(seq) || !chatLinks(body).length || !allowed({ botId }) || !soleDirect(conn, chat.key, botId)) return false
    const task = create(conn, { chat, sender: { id: chat.key } }, { botId }, true)
    if (!task) return false
    publish(task, body, seq)
    return true
  }

  // Project only operational facts. The work view can also contain model
  // text, tool arguments, file names and approval details.
  function progress(task, question, messageId) {
    const id = task.session
    const live = rt.live.get(id)
    const turn = live?.turn
    const checks = task.checks ??= []
    const current = () => {
      const owner = active.get(id)
      return owner?.checks === checks && visible(owner, turn)
    }
    if (!current()) return false
    if (messageId) {
      if (checks.includes(messageId)) return true
      checks.push(messageId)
      if (checks.length > 32) checks.shift()
    }
    const codex = rt.codexProgress?.(id)
    const now = Date.now()
    const elapsed = at => now - at < 1000 ? '不到 1 秒' : Math.floor((now - at) / 1000) + ' 秒'
    const call = [...(live.calls?.values() ?? [])].at(-1)
    const since = call?.since ?? codex?.toolSince
    const step = steps.get(id)?.step
    const parts = []
    if (question?.startsWith('还在吗')) parts.push('在')
    if (question?.startsWith('回我一下')) parts.push('收到')
    if (rt.waitsForApproval?.(id)) parts.push('正在等待你的审批')
    else if (rt.state.questions?.[id]) parts.push('正在等待你回答问题')
    else {
      if (question?.startsWith('卡住了吗')) parts.push('仅凭耗时还不能判断是否卡住')
      parts.push(Number.isFinite(since) ? '工具调用中，已用' + elapsed(since) : '本轮仍在进行，正在等待下一条结果')
    }
    if (Number.isSafeInteger(step)) parts.push('当前步骤 ' + step)
    if (Number.isFinite(live.since)) parts.push('本轮已用' + elapsed(live.since))
    const lastTool = Math.max(task.lastToolAt ?? 0, codex?.lastToolAt ?? 0)
    if (task.lastAnswerAt > lastTool) parts.push('距上次生成答复' + elapsed(task.lastAnswerAt))
    else if (lastTool) parts.push('距上次工具返回' + elapsed(lastTool))
    const text = parts.join('。') + '。'
    queue(task, {
      text, valid: current,
      after: () => { if (question && current()) codex?.remember?.(question) },
    })
    return true
  }

  async function handle(conn, msg, body) {
    if (conn.platform !== 'wecom') return false
    const match = command.exec(body)
    const check = !match && body.length <= 64 && statusQuestion.test(body)
    if (msg.chat.kind === 'direct' && (check || body === '进度' || (body === '/status' && language().startsWith('zh')))) {
      // A newer instruction can still be in the inbox during a long tool.
      // Report the running task, without replacing its owner or file choices.
      const latestTask = latest(conn, msg, false)
      const running = latestTask && active.get(latestTask.session)
      if (running && mine(running, conn, msg) && progress(running, check ? body : undefined, msg.messageId)) return true
    }
    if (!match) return false
    const op = match[1]?.toLowerCase() ?? aliases[match[3]]
    const number = match[2] ?? match[4]
    const reply = text => enqueue(conn, msg.chat.key, { chat: msg.chat, text })
    if (op === 'help') {
      reply(say('单聊可发「进度」「验收」「改动」「文件」「文件 1」。直接发消息可插话，用 /steer 内容 可获取接收确认，/queue 内容 可排队，/stop 请求停止。请让 Bot 用 Markdown 链接列出交付物。', 'In a direct chat use /status, /review, /diff, /files or /file 1. Send directly to steer, /steer text for confirmation, /queue text to wait or /stop to interrupt. Ask the Bot for Markdown links to deliverables.'))
      return true
    }
    const task = latest(conn, msg, op === 'file' || op === 'files')
    if (!task) {
      reply(say('暂无可查看的单聊任务。请先在已配对的单聊里发起任务。', 'Start a task in a paired direct chat first.'))
      return true
    }
    await task.pending
    if (op === 'file' || op === 'files') {
      if (number) deliver(task, Number(number) - 1)
      else queue(task, { text: files(task) || say('暂无可取的交付物。', 'No deliverables yet.'), buttons: buttons(task) })
    } else if (op === 'diff') {
      const diff = task.diff
      const note = diff ? say('已跟踪的代码改动，跳过 ', 'Tracked code changes. Skipped ') + diff.skipped + '\n' + diff.paths.join('\n') : ''
      const patch = diff?.patch ? '\n' + diff.patch.slice(0, 6000) + (diff.patch.length > 6000 || diff.truncated ? '\n…' : '') : ''
      queue(task, { text: (note + patch || say('本轮尚无可查看的仓库改动。', 'No repository diff available for this turn.')) + link(task) })
    } else {
      const result = op === 'review' ? '\n' + task.tests.join(' · ') + '\n' + task.text.slice(-4000) + '\n' + files(task) : ''
      queue(task, { text: label(task) + ' · ' + task.title + '\n' + task.steps.slice(-4).join(' → ') + result + link(task) })
    }
    return true
  }

  // The separate review browser keeps its original workspace-only scope.
  const browserFiles = task => task.files.filter(file => !file.direct)
  const summary = t => ({ id: t.id, at: t.at, status: t.status, title: t.title, bot: rt.botOf(t.target.botId).name, count: browserFiles(t).length })
  async function request(params = {}) {
    sweep()
    if (params.op === 'list') return [...tasks.values()].filter(t => !t.mirror).reverse().map(summary)
    const task = tasks.get(params.id)
    if (!valid(task) || task.mirror) throw unavailable()
    if (params.op === 'get') return {
      ...summary(task), steps: task.steps, tests: task.tests, text: task.text, diff: task.diff,
      files: browserFiles(task).map(({ name, size }) => ({ name, size })), current: canContinue(task),
    }
    if (params.op === 'file') {
      const { offset } = params
      if (!Number.isSafeInteger(params.index)) throw unavailable()
      const index = task.files.indexOf(browserFiles(task)[params.index])
      const size = 256 * 1024
      if (index < 0 || !Number.isSafeInteger(offset) || offset < 0 || offset % size || offset >= task.files[index].size) throw unavailable()
      // One bounded snapshot for the current download. Always revalidate on byte zero.
      const { data } = offset && cached?.task === task && cached.index === index ? cached : await load(task, index)
      forgetFile()
      if (offset + size < data.length) {
        const timer = setTimeout(forgetFile, 30000)
        timer.unref?.()
        cached = { task, index, data, timer }
      }
      return { chunk: data.subarray(offset, offset + size).toString('base64') }
    }
    if (!canContinue(task)) throw unavailable()
    if (params.op === 'stop' && active.get(task.session) === task) return Boolean(await rt.stopChat(task.target.botId))
    if (params.op === 'send' && typeof params.text === 'string' && params.text.trim() && params.text.length <= 4000) {
      const text = params.text.trim()
      await start(connection(task.connId), { chat: task.chat, sender: { id: task.sender }, text }, task.target, [{ type: 'text', text }])
      return true
    }
    throw unavailable()
  }
  function accepts(conn, botId, key) {
    const id = rt.chatOf(botId)
    if (!owners.has(id)) return true
    const task = owners.get(id)
    return valid(task) && task.connId === conn.id && task.chat.key === key
  }
  return { event, answer, mirror, pick, accepts, start, handle, request, remove, sweep, publishAsync, steerResult }
}
