// A WeCom query connection trusts one explicitly approved group, never the
// sender's other chats. No sender is added to the normal direct-message list.
import { createHash, randomUUID } from 'node:crypto'
import { reminderText } from '../schedules.js'
import { isScheduleChange } from '../../shared/schedule.js'
import { createAutoSearchProvider } from '../../../web-search.js'
import { querySchedules } from './query-schedules.js'
import { editionQuestion, readEditions } from './edition-context.js'
import { editionRooms } from './edition-room.js'
import { contextExcerpt } from '../text.js'

const WAIT_MS = 600_000
const HISTORY_MS = 900_000
const MAX_MEMBERS = 256
const MAX_EXCHANGES = 3
const MAX_PENDING = 128

const validBot = (rt, bot) => bot?.private === true && ['read-only', 'danger-full-access'].includes(bot.permission)
  && !rt.isMain(bot.id) && !!bot.workDir && rt.engineOfBot(bot) === 'local-codex-cli'

export function createGroupQueries(rt, connections, sendText, translate) {
  const forBot = id => Object.values(connections()).find(conn => conn.groupQuery && conn.botId === id)
  const pending = new Map()
  const waiting = new Map()
  const recent = new Map()
  const generations = new Map()
  const forget = key => {
    clearTimeout(recent.get(key)?.expiry)
    recent.delete(key)
  }
  function remove(id) {
    generations.set(id, (generations.get(id) ?? 0) + 1)
    for (const [key, request] of pending) if (request.conn.id === id) {
      clearTimeout(request.timer)
      pending.delete(key)
    }
    for (const [session, entries] of waiting) {
      const keep = entries.filter(request => request.conn.id !== id)
      if (keep.length) waiting.set(session, keep)
      else waiting.delete(session)
    }
    for (const [key, value] of recent) if (value.connId === id) forget(key)
  }
  // Use DS Bot's existing keyless public search fallback when the CLI's
  // native search is unavailable. No caller-supplied endpoint or account.
  const search = createAutoSearchProvider({
    webFetch: (request, signal) => rt.ctx.get('web').fetch(request, signal),
  }, { native: false })
  const live = conn => conn?.enabled === true && conn.platform === 'wecom' && connections()[conn.id] === conn
    && validBot(rt, rt.botOf(conn.botId)) && rt.readOnly() === undefined
  const ready = conn => live(conn) && !!conn.groupQuery?.chatKey
    && conn.chats?.[conn.groupQuery.chatKey]?.kind === 'group'
    && conn.chats[conn.groupQuery.chatKey].target?.botId === conn.botId

  const desks = editionRooms(rt, forBot, ready)

  async function arm(conn) {
    const bot = rt.botOf(conn.botId)
    if (conn.groupQuery) return
    if (!live(conn) || forBot(conn.botId) || conn.paired?.length || Object.keys(conn.chats ?? {}).length
      || Object.values(connections()).some(other => other !== conn && (other.botId === conn.botId
        || Object.values(other.chats ?? {}).some(chat => chat.target?.botId === conn.botId)))) {
      throw new Error('Use a dedicated WeCom connection and a private Codex Bot with its own folder and an explicit permission preset.')
    }
    const tasks = await rt.scheduleEndpoint('schedules')
    if (tasks.tasks.some(task => task.botId === bot.id) || !live(conn) || conn.paired?.length || Object.keys(conn.chats ?? {}).length) {
      throw new Error('Use a Bot without existing tasks or paired chats.')
    }
    conn.requests = []
    conn.groupQuery = { tasks: {} }
    await rt.save()
  }

  async function bind(conn, request, body) {
    if (!live(conn) || conn.groupQuery.chatKey || request.chatKind !== 'group' || !request.chatKey
      || body.groupQuery !== true || body.chatKey !== request.chatKey) {
      throw new Error('Confirm the matching WeCom group request for this dedicated Bot.')
    }
    const key = request.chatKey
    conn.chats = { [key]: { kind: 'group', title: String(body.title ?? '').slice(0, 64), at: Date.now(), target: { botId: conn.botId } } }
    conn.requests = []
    conn.groupQuery.chatKey = key
    await rt.save()
  }

  async function receive(conn, msg, text) {
    const { chat, sender } = msg
    if (!ready(conn) || chat.kind !== 'group' || chat.key !== conn.groupQuery.chatKey || !msg.mentioned || !sender.id) return
    const generation = generations.get(conn.id)
    const sessionId = rt.chatOf(conn.botId)
    const active = () => generation === generations.get(conn.id) && ready(conn) && chat.key === conn.groupQuery.chatKey
      && rt.chatOf(conn.botId) === sessionId && rt.chatOwners.get(sessionId) === conn.botId
    if (!text || msg.mediaFailed || msg.images?.length || msg.files?.length) {
      await sendText(conn, chat, translate('queryText'), active)
      return
    }
    // Only the authenticated sender, never a name or command in the message,
    // determines ownership of a subscription. Do not expose account ids to Codex.
    const member = createHash('sha256').update(JSON.stringify([conn.id, chat.key, sender.id])).digest('hex')
    const requestId = 'im:wecom:query:' + randomUUID()
    const editions = await readEditions(rt.botOf(conn.botId).workDir, conn.id, chat.key)
    if (!active()) return
    if (pending.size >= MAX_PENDING) {
      await sendText(conn, chat, translate('queryFull'), active)
      return
    }
    const request = { conn, member, text, editions, chatKey: chat.key, active, sessionId }
    pending.set(requestId, request)
    request.timer = setTimeout(() => {
      if (!pending.delete(requestId) || !active()) return
      // Expire just this ticket. A late user/message cannot revive it.
      void Promise.resolve().then(() => active() && sendText(conn, chat, translate('queryTimeout'), active))
        .catch(() => rt.warn?.('ds-bot: WeCom queue timeout notice failed'))
    }, WAIT_MS)
    request.timer.unref?.()
    try {
      const accepted = await rt.sendUser({ sessionId: conn.botId, content: [{ type: 'text', text }], requestId, queueOnly: true })
      if (accepted === false) throw new Error('Not admitted')
    } catch {
      clearTimeout(request.timer)
      if (pending.delete(requestId) && active()) await sendText(conn, chat, translate('queryFailed'), active)
    }
  }

  // The host's actual user/message event, not a lookalike in the conversation,
  // establishes the origin. Desktop prompts, profile notices and other Bots have
  // no ticket. A reminder only carries an opaque reference to a registered query.
  function event(session, event) {
    if (event.type !== 'user/message') return
    if (desks.event(session.id, event.data?.source)) return
    const conn = forBot(rt.chatOwners.get(session.id))
    if (!conn || !ready(conn)) return
    const { source, content } = event.data ?? {}
    const jobs = waiting.get(session.id) ?? []
    if (source?.kind === 'user') {
      const request = pending.get(source.rpcId)
      if (request?.conn !== conn || request.sessionId !== session.id || !request.active()) return
      clearTimeout(request.timer)
      pending.delete(source.rpcId)
      jobs.push(request)
    } else if (source?.kind === 'schedule') {
      if (isScheduleChange(event.data)) return
      const raw = Array.isArray(content) ? content.map(block => block.text ?? '').join('\n') : String(content ?? '')
      for (const line of reminderText(raw).split('\n')) {
        const ref = /^(?:\[Scheduled task\] )?WeCom public query ([a-f0-9-]{36})$/.exec(line)?.[1]
        const task = ref && conn.groupQuery.tasks[ref]
        if (task) jobs.push({ conn, text: task.topic })
      }
    }
    if (jobs.length) waiting.set(session.id, jobs)
  }

  function take(sessionId) {
    const deskJobs = desks.take(sessionId)
    if (deskJobs !== undefined) return deskJobs
    const conn = forBot(rt.chatOwners.get(sessionId))
    if (!conn) return
    const jobs = waiting.get(sessionId) ?? []
    waiting.delete(sessionId)
    const bot = rt.botOf(conn.botId)
    const generation = generations.get(conn.id)
    const group = conn.groupQuery?.chatKey
    return jobs.filter(job => job.conn === conn && ready(conn) && (!job.active || job.active())).map(({ member, text, editions }) => {
      const active = () => generation === generations.get(conn.id) && ready(conn) && group === conn.groupQuery.chatKey
        && rt.chatOf(conn.botId) === sessionId && rt.chatOwners.get(sessionId) === conn.botId
      const key = member && JSON.stringify([member, sessionId])
      // Several questions can leave the inbox together. Resolve and freeze
      // each job's own context only when the serial runner reaches it.
      let snapshot
      const context = () => {
        if (snapshot) return snapshot
        const now = Date.now()
        const history = (recent.get(key)?.entries ?? []).filter(item => now - item.at < HISTORY_MS)
        const last = history.at(-1)
        const groupEdition = member && editionQuestion(editions, text, now, last?.edition)
        snapshot = {
          history, previous: last?.exchange, earlier: history.length > 1 ? history.slice(0, -1).map(item => item.exchange) : undefined,
          groupEdition, schedules: member && !groupEdition?.editorial ? querySchedules(rt, conn, member, text, active) : undefined,
        }
        return snapshot
      }
      let published = false
      return {
        active, cwd: bot.workDir, permission: bot.permission, name: bot.name, instructions: bot.instructions,
        question: text,
        get previous() { return context().previous },
        get earlier() { return context().earlier },
        get groupEdition() { return context().groupEdition },
        failureMessage: translate('queryFailed'),
        search: rt.ctx.get?.('web')?.fetch ? async (query, signal) => {
          const result = await search.search({ query, maxResults: 8 }, signal)
          return { sources: result.sources.slice(0, 8) }
        } : undefined,
        get schedules() { return context().schedules },
        async publish(answer) {
          if (!active() || published) return
          published = true
          const { history, groupEdition } = context()
          await sendText(conn, { key: group, kind: 'group', title: conn.chats[group].title }, answer, active)
          if (member && active() && answer !== translate('queryFailed')) {
            const edition = groupEdition?.matches?.length ? {
              day: groupEdition.selectedIssue.day, numbers: groupEdition.matches.map(s => s.number),
            } : undefined
            const item = { at: Date.now(), exchange: [contextExcerpt(text, 1200), contextExcerpt(answer, 1200)], edition }
            forget(key)
            const expiry = setTimeout(() => forget(key), HISTORY_MS)
            expiry.unref?.()
            recent.set(key, { connId: conn.id, entries: [...history, item].slice(-MAX_EXCHANGES), expiry })
            if (recent.size > MAX_MEMBERS) forget(recent.keys().next().value)
          }
        },
      }
    })
  }
  return { forBot, arm, bind, receive, event, take, remove, desks }
}
