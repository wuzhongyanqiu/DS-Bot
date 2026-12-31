import { randomUUID } from 'node:crypto'
import { chatLinks } from '../../shared/chat-files.js'
import { readReplyLink } from '../chat-files.js'
import { beginDiff, collectFiles, finishDiff, readDelivery, reviewLinks, reviewRoot, reviewText } from './review-files.js'

const LIFE = 24 * 60 * 60 * 1000
const MAX = 32
const MAX_PENDING = 128
const QUIET_MS = 30_000
const command = /^(?:\/(help|review|status|diff)|(帮助|验收|进度|改动))$/i
const aliases = { 帮助: 'help', 验收: 'review', 进度: 'status', 改动: 'diff' }
const fileCommand = /^(?:\/files?\b|文件)\s*(?:(#[\da-f]{8})(?:\s+|$))?(全部|all|\d{1,3}(?:[\s、,，]+\d{1,3})*)?$/i
const fileTag = task => '#' + task.id.slice(0, 8)
// Match the whole text only. A qualification, another instruction or media
// belongs to the ordinary user-input path.
const statusQuestion = /^(?:现在)?(?:怎么样了|还?在吗|回我一下|卡住了吗|进度|进度怎么样了?|进度如何|进展如何|到哪一步了|做到哪了|有进展吗|还在跑吗|好了吗|(?:处理|做)完了吗|完成了吗)\s*[？?！!。…]*$/u
const inFlight = task => !task.mirror && (task.status === 'queued' || task.status === 'running')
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
    if (!task || tasks.get(task.id) !== task || (!inFlight(task) && Date.now() - (task.endedAt ?? task.at) > LIFE) || rt.readOnly() !== undefined) return false
    const conn = connection(task.connId)
    const chat = conn?.chats?.[task.chat.key]
    if (!chat || chat.kind !== 'direct' || conn.enabled === false || conn.platform !== 'wecom' || !paired(conn, task.sender)) return false
    const target = resolveTarget(conn, chat)
    return allowed(target) && target.botId === task.target.botId && rt.chatOf(target.botId) === task.session &&
      (!task.mirror || soleDirect(conn, task.chat.key, target.botId)) &&
      (rt.workDirOf(target) ?? rt.teamFolder()) === task.folder
  }
  const expire = task => {
    clearTimeout(task.quiet)
    tasks.delete(task.id)
    if (cached?.task === task) forgetFile()
    if (owners.get(task.session) === task) owners.set(task.session, null)
    // Keep a tombstone through turn/end. Revocation must never restore fan-out mid-turn.
    if (active.get(task.session) === task) active.set(task.session, null)
  }
  const sweep = () => {
    for (const task of tasks.values()) {
      if (!valid(task)) { expire(task); continue }
      // An unclaimed or withdrawn request must not occupy capacity forever.
      // An old but still present inbox entry keeps its sender and reply route.
      if (!task.mirror && task.status === 'queued' && Date.now() - task.at > LIFE) {
        const inbox = rt.ctx.get?.('agents')?.get(task.session)?.inbox
        if (!inbox || [...inbox.nextStep, ...inbox.nextTurn].some(m => m.source?.rpcId === 'im:wecom:review:' + task.id)) continue
        expire(task)
      }
    }
  }
  const remove = id => {
    for (const task of tasks.values()) if (task.connId === id) expire(task)
  }
  const queue = (task, job) => {
    if (valid(task)) enqueue(connection(task.connId), task.chat.key, { chat: task.chat, valid: () => valid(task), ...job })
  }
  const url = task => task.mirror ? undefined : rt.reviewUrl?.(task.id)
  const link = task => url(task) ? '\n' + say('用 Safari 查看 ', 'Open in Safari ') + url(task) : ''
  const files = task => task.files.length ? fileTag(task) + '\n' + task.files.map(({ name }, index) => (index + 1) + '. ' + name).join('\n') : ''
  const buttons = task => task.files.map(file => {
    file.action ??= 'f:' + randomUUID()
    return { data: file.action, label: file.name }
  })
  const issue = task => ({
    admission: say('提交未确认，请先检查桌面对话再决定是否重发。', 'Submission unconfirmed. Check the desktop chat before resending.'),
    error: say('本轮执行出错，未能正常完成。请先核对已有结果，再告诉我从哪里继续。', 'This turn failed. Check partial results before asking me to continue.'),
    empty: say('本轮已结束，但没有可发送的答复。请先核对桌面对话。', 'The turn ended without a visible reply. Check the desktop chat.'),
  })[task.issue]
  const deliveryNote = task => ({
    failed: say('有答复发送失败。请发「验收」或查看桌面对话。', 'A reply could not be sent. Use /review or check the desktop chat.'),
    unknown: say('有答复未收到回执，未自动重发。请先核对聊天记录，或发「验收」。', 'A delivery is unconfirmed. No automatic resend. Check the chat or use /review.'),
  })[task.delivery]
  const label = task => [issue(task) ?? ({
    queued: say('排队中', 'Queued'), running: say('处理中', 'In progress'),
    ended: say('本轮已结束', 'Turn ended'), stopped: say('已中断', 'Interrupted'),
  })[task.status], deliveryNote(task)].filter(Boolean).join(' ')
  const mine = (t, conn, msg) => msg.chat.kind === 'direct' && t.connId === conn.id &&
    t.chat.key === msg.chat.key && t.sender === msg.sender.id && valid(t)
  const latest = (conn, msg) => [...tasks.values()].reverse().find(t => !t.mirror && mine(t, conn, msg))
  const canContinue = task => !task.superseded && ![...tasks.values()].some(other => !other.mirror && other !== task && other.session === task.session && other.order > task.order)
  const directAllowed = task => task.chat.key === task.sender && soleDirect(connection(task.connId), task.chat.key, task.target.botId)
  const sameOwner = (a, b) => a.connId === b.connId && a.chat.key === b.chat.key && a.sender === b.sender
    && a.target.botId === b.target.botId && a.session === b.session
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

  // A list belongs to a reply, not to the most recent prompt. A new
  // attachment-free question (even a queued one) leaves it usable.
  async function selectFiles(conn, msg, match) {
    const scoped = [...tasks.values()].filter(task => mine(task, conn, msg))
    await Promise.all(scoped.map(t => t.pending))
    const tag = match[1]?.toLowerCase()
    const lists = scoped.filter(t => mine(t, conn, msg) && t.files.length && (!tag || tag === fileTag(t)))
      .sort((a, b) => b.fileOrder - a.fileOrder)
    const task = lists[0]
    if (!task || (tag && lists.length !== 1)) {
      enqueue(conn, msg.chat.key, { chat: msg.chat,
        valid: () => connection(conn.id) === conn && paired(conn, msg.sender.id),
        text: say('没有可用的文件清单。请让 Bot 重新列出原文件的链接。', 'No current file list. Ask the Bot to list the original file links again.') })
      return
    }
    const all = /^(全部|all)$/i.test(match[2])
    const indices = all ? task.files.map((_, i) => i)
      : match[2] ? [...new Set(match[2].split(/[\s、,，]+/).map(n => Number(n) - 1))] : []
    const invalid = indices.some(i => !task.files[i])
    const ambiguous = !tag && !invalid && indices.length && !(task.confirmedUntil > Date.now()) && lists.slice(1).some(other =>
      (all && task.files.length !== other.files.length) || indices.some(i => {
        const file = other.files[i]
        return file && (file.path !== task.files[i].path || file.hash !== task.files[i].hash)
      }))
    if (!indices.length || ambiguous || invalid) {
      const note = invalid ? say('编号不在清单中，本次未发送文件。', 'Invalid number. No files were sent.')
        : ambiguous ? say('有多份文件清单。请核对下面的文件名，或点原答复的文件卡。', 'Multiple lists match. Check the names below or use the original file card.') : ''
      const hint = say('可点卡片，也可回复「文件 ' + fileTag(task) + ' 1」取第一份。', 'Choose a button or send /file ' + fileTag(task) + ' 1 for the first file.')
      const order = task.fileOrder
      queue(task, { text: [note, files(task), hint].filter(Boolean).join('\n'), buttons: buttons(task),
        after: () => { if (task.fileOrder === order && !tag) task.confirmedUntil = Date.now() + 300_000 } })
      return
    }
    for (const i of indices) deliver(task, i)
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
    // History pressure must never disown an admitted turn. Only completed
    // records which have finished preparing and sending can be evicted.
    const history = [...tasks.values()].filter(t => !inFlight(t) && !t.sending)
      .sort((a, b) => (a.fileOrder ?? 0) - (b.fileOrder ?? 0))
    while (history.length >= MAX) expire(history.shift())
    if (tasks.size >= MAX_PENDING + MAX || (!mirror && [...tasks.values()].filter(inFlight).length >= MAX_PENDING)) return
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
      return readReplyLink(rt, task.target.botId, task.session, seq, path, task.root)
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
    if (!task) {
      enqueue(conn, msg.chat.key, { chat: msg.chat, valid: () => connection(conn.id) === conn && paired(conn, msg.sender.id),
        text: say('当前排队任务太多，这条消息未提交。请稍后重试。', 'Queue full. This message was not submitted. Please try later.') })
      throw unavailable()
    }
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
      const accepted = await rt.sendUser({ sessionId: target.botId, content, requestId: 'im:wecom:review:' + task.id, queueOnly })
      if (accepted === false) throw unavailable()
      if (queueOnly && task.status === 'queued') queue(task, { text: say('已按你的选择排队，将在后续回合处理。', 'Queued for a later turn as requested.') })
      return true
    } catch {
      // A late admission may still arrive with this rpcId. Never issue a
      // second prompt, or erase an already running review on RPC timeout.
      if (valid(task) && task.status === 'queued') {
        task.status = 'stopped'
        task.issue = 'admission'
        queue(task, { text: issue(task), valid: () => valid(task) && task.issue === 'admission' })
        rt.noteFailure?.({ source: 'im', sessionId: task.session, code: 'wecom/submission', text: 'WeCom submission unconfirmed.' })
      }
      throw unavailable()
    }
  }

  const visible = (task, turn) => valid(task) && directAllowed(task) && turn !== undefined
    && rt.live.get(task.session)?.turn === turn && rt.chatOwners.get(task.session) === task.target.botId
    && !rt.groupOwners.has(task.session) && !(rt.state.exchangeTurns?.[task.session] ?? []).includes(turn)

  function steerResult(id, rpcId, confirmed) {
    const prefix = 'im:wecom:review:'
    if (typeof rpcId !== 'string' || !rpcId.startsWith(prefix)) return
    const task = tasks.get(rpcId.slice(prefix.length))
    if (task?.session !== id || !valid(task) || task.receipt || (confirmed === true && !task.confirmSteer)) return
    task.receipt = true
    task.confirmSteer = false
    if (confirmed === 'queued') {
      queue(task, { text: say('当前回合未接收插话，已改为排队，原任务继续。', 'This turn could not accept the follow-up. It is queued behind the current work.') })
      return
    }
    queue(task, { text: confirmed
      ? say('当前 Codex 回合已接收插话，模型可能仍在处理上一步。', 'Codex accepted the input. The model may still be finishing its previous step.')
      : say('插话是否送达尚未确认。为避免重复执行，未自动重发，请先核对结果。', 'Delivery is uncertain. Check the result before resending. No automatic retry.') })
  }

  // Only a contiguous prefix can move ahead of assistant/message. Local files
  // need the persisted sequence for file access, so keep them and all
  // subsequent blocks on the ordinary ordered path.
  function publishAsync(id, index, body, held) {
    const task = active.get(id)
    if (body.length > 96000 || reviewLinks(body).length || chatLinks(body).length) return
    if (held) {
      const turn = rt.live.get(id)?.turn
      if (!visible(task, turn) || task.turn !== turn || task.route.revoked) return
      // Do not infer ownership from the Bot alone. Every still pending
      // steered input must name a validated request from this same chat.
      const messages = rt.privateSteers?.(id) ?? []
      if (!messages.length || messages.length !== held.size || messages.length > MAX_PENDING) return
      let target
      for (const message of messages) {
        const rpcId = message.source?.rpcId
        if (!held.has(message.id) || typeof rpcId !== 'string' || !rpcId.startsWith('im:wecom:review:')) return
        target = tasks.get(rpcId.slice('im:wecom:review:'.length))
        if (!valid(target) || !sameOwner(task, target)) return
      }
      clearTimeout(task.quiet)
      const receipt = { turn, route: task.route }
      publish(target, body, undefined, receipt)
      return receipt
    }
    const step = steps.get(id)
    if (!step || step.posted.length !== index || !visible(task, step.turn)) return
    publish(task, body)
    step.posted.push(body)
  }

  function bindAsync(id, index, body, receipt) {
    const step = steps.get(id)
    if (step?.turn !== receipt.turn) return
    // The queue slot was reserved even if its receipt was lost. A changed
    // owner must not receive the old block through ordinary reflection.
    step.posted[index] = body
    const owner = active.get(id)
    if (owner?.route === receipt.route) {
      owner.lastAnswerAt ??= Date.now()
      clearTimeout(owner.quiet)
    }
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
      if (prev) {
        clearTimeout(prev.quiet)
        prev.status = 'ended'
        prev.endedAt = Date.now()
      }
      active.delete(id)
      const request = String(source.rpcId ?? '')
      const prefix = 'im:wecom:review:'
      const task = request.startsWith(prefix) ? tasks.get(request.slice(prefix.length)) : undefined
      if (request.startsWith(prefix)) {
        if (task?.session !== id || !valid(task)) {
          if (prev) prev.route.revoked = true
          active.set(id, null)
          owners.set(id, null)
          return
        }
        // A new instruction can be claimed while earlier status replies
        // still await delivery. Keep their scope only for an unbroken owner.
        if (prev && valid(prev) && sameOwner(prev, task)) {
          task.checks = prev.checks
          task.route = prev.route
        } else {
          if (prev) prev.route.revoked = true
          task.route = {}
        }
        owners.set(id, task)
        active.set(id, task)
        task.status = 'running'
        task.issue = undefined
        task.turn = rt.live.get(id)?.turn ?? event.data?.turn
        // One factual acknowledgement, only while the same private request
        // is still live and has neither answered nor received a status check.
        task.quiet = setTimeout(() => {
          if (active.get(id) !== task || task.lastAnswerAt || task.checked || !visible(task, task.turn)) return
          progress(task, undefined, undefined, true)
        }, QUIET_MS)
        task.quiet.unref?.()
      } else {
        if (prev) prev.route.revoked = true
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
    if (event.type === 'turn/start') task.turn = event.data?.turn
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
      clearTimeout(task.quiet)
      active.delete(id)
      const kind = event.data?.reason?.kind
      task.endedAt = Date.now()
      task.status = ['aborted', 'error', 'failed'].includes(kind) ? 'stopped' : 'ended'
      const turn = event.data?.turn ?? task.turn
      if (valid(task) && !(rt.state.exchangeTurns?.[id] ?? []).includes(turn) && (task.turn === undefined || task.turn === turn)) {
        if (kind === 'error' || kind === 'failed') task.issue = 'error'
        else if (kind === 'completed' && !task.lastAnswerAt && !rt.state.questions?.[id] && !rt.state.views?.[id] && !rt.waitsForApproval?.(id)) task.issue = 'empty'
        if (task.issue) queue(task, { text: issue(task) })
      }
      task.pending = task.pending.then(async () => {
        if (valid(task)) task.diff = await finishDiff(rt, task)
      }).catch(() => {})
    }
  }

  let fileOrder = 0
  function publish(task, body, seq, receipt) {
    clearTimeout(task.quiet)
    task.lastAnswerAt = Date.now()
    task.sending = (task.sending ?? 0) + 1
    // One assistant/message can contain several text blocks. Only the last
    // file block offers choices, with stable positions for the entire reply.
    let offer
    if (reviewLinks(body).length) {
      if (!task.offer || task.offer.seq !== seq || !Number.isSafeInteger(seq)) task.offer = { seq, added: 0 }
      offer = task.offer
      offer.last = ++fileOrder
    }
    const position = offer?.last
    const prepared = task.pending.then(async () => {
      if (task.mirror) task.root = await reviewRoot(rt, task.folder).catch(() => undefined)
      if (!valid(task)) return
      const { text, added, blocked } = await collectFiles(rt, task, body.slice(0, 96000), seq)
      task.text = (task.text + '\n' + text).trim().slice(-32000)
      if (offer) offer.added += added
      const list = offer && offer.last === position && offer.added
      if (list) {
        task.fileOrder = position
        task.confirmedUntil = undefined
      }
      const hint = list ? '\n\n' + files(task) + '\n' + say('选中附件后确认，或回复「文件 ' + fileTag(task) + ' 1」取第一份，「文件 ' + fileTag(task) + ' 全部」取全部。',
        'Select a file and confirm, or send /file ' + fileTag(task) + ' 1 for the first file or /file ' + fileTag(task) + ' all for all.') : ''
      const notice = blocked ? '\n' + say('有附件未通过位置、内容或大小检查，或文件已不可用。请在工作目录重新生成。', 'Some files are unavailable or outside the location, content or size limits. Regenerate them in the workspace.') : ''
      return { text: text + hint + notice + link(task), buttons: list ? buttons(task) : undefined }
    }).catch(() => ({ text: say('答复整理失败，请在桌面查看原文。', 'Could not prepare this reply. Check the desktop chat.') }))
    task.pending = prepared.then(() => {})
    // Reserve the FIFO slot before any file I/O. A later text reply or a
    // faster second lookup must not overtake the card it refers to.
    queue(task, {
      prepared,
      discard: () => { task.sending-- },
      valid: () => valid(task) && (!receipt || (!receipt.route.revoked && directAllowed(task)
        && !(rt.state.exchangeTurns?.[task.session] ?? []).includes(receipt.turn))),
      after: () => { task.sending-- },
      failed: unknown => {
        task.sending--
        if (!valid(task)) return
        const first = !task.delivery
        if (first || unknown) task.delivery = unknown ? 'unknown' : 'failed'
        rt.noteFailure?.({ source: 'im', sessionId: task.session, code: 'wecom/' + task.delivery,
          text: unknown ? 'WeCom reply receipt missing. No automatic resend.' : 'WeCom reply delivery failed.' })
        // One short notice; a failed notice cannot enqueue another notice.
        if (first) queue(task, { text: deliveryNote(task) })
      },
    })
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
      !Number.isSafeInteger(seq) || !reviewLinks(body).length || !allowed({ botId }) || !soleDirect(conn, chat.key, botId)) return false
    const task = [...tasks.values()].find(t => t.mirror && t.seq === seq && t.session === session && t.connId === conn.id
      && t.chat.key === chat.key && valid(t)) ?? create(conn, { chat, sender: { id: chat.key } }, { botId }, true)
    if (!task) return false
    task.seq = seq
    publish(task, body, seq)
    return true
  }

  // Project only operational facts. The work view can also contain model
  // text, tool arguments, file names and approval details.
  function progress(task, question, messageId, automatic = false) {
    const id = task.session
    const live = rt.live.get(id)
    const turn = live?.turn
    const checks = task.checks ??= []
    const current = () => {
      const owner = active.get(id)
      return owner?.checks === checks && visible(owner, turn) && (!automatic || (owner === task && !task.lastAnswerAt && !task.checked))
    }
    if (!current()) return false
    if (!automatic) {
      task.checked = true
      clearTimeout(task.quiet)
    }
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
    if (question?.startsWith('还在吗') || question?.startsWith('在吗')) parts.push('在')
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
    const text = automatic && !language().startsWith('zh')
      ? rt.waitsForApproval?.(id) ? 'Waiting for your approval.' : rt.state.questions?.[id] ? 'Waiting for your answer.' : 'Still working. Send /status to check progress.'
      : parts.join('。') + '。'
    queue(task, {
      text, valid: current,
      after: () => { if (question && current()) codex?.remember?.(question) },
    })
    return true
  }

  async function handle(conn, msg, body) {
    if (conn.platform !== 'wecom') return false
    const selection = body.length <= 128 && msg.chat.kind === 'direct' && fileCommand.exec(body)
    if (selection) {
      await selectFiles(conn, msg, selection)
      return true
    }
    const match = command.exec(body)
    const check = !match && body.length <= 64 && statusQuestion.test(body)
    if (msg.chat.kind === 'direct' && (check || body === '进度' || body.toLowerCase() === '/status')) {
      // A newer instruction can still be in the inbox during a long tool.
      // Report the running task, without replacing its owner or file choices.
      const latestTask = latest(conn, msg)
      const running = latestTask && active.get(latestTask.session)
      if (running && mine(running, conn, msg) && progress(running, check ? body : undefined, msg.messageId)) return true
    }
    if (!match) return false
    const op = match[1]?.toLowerCase() ?? aliases[match[2]]
    const reply = text => enqueue(conn, msg.chat.key, { chat: msg.chat, text })
    if (op === 'help') {
      reply(say('单聊可发「进度」「验收」「改动」。发「文件」查看清单，点原卡片或回复「文件 1 2」「文件 全部」领取。多份清单请带上对应的 #编号。直接发消息可插话，用 /steer 内容 获取接收确认，/queue 内容 排队，/stop 请求停止。', 'In a direct chat use /status, /review or /diff. Send /files to list attachments, then use the original card, /file 1 2 or /file all. Include the list #ID for a specific reply. Use /steer text for confirmation, /queue text to wait or /stop to interrupt.'))
      return true
    }
    const current = latest(conn, msg)
    const running = current && active.get(current.session)
    const task = running && mine(running, conn, msg) ? running : current
    if (!task) {
      reply(say('暂无可查看的单聊任务。请先在已配对的单聊里发起任务。', 'Start a task in a paired direct chat first.'))
      return true
    }
    await task.pending
    if (op === 'diff') {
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
  const summary = t => ({ id: t.id, at: t.at, status: t.status, title: t.title, bot: rt.botOf(t.target.botId).name, count: browserFiles(t).length,
    ...(t.issue ? { issue: t.issue } : {}), ...(t.delivery ? { delivery: t.delivery } : {}) })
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
  return { event, answer, mirror, pick, accepts, start, handle, request, remove, sweep, publishAsync, bindAsync, steerResult }
}
