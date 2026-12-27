// A WeCom query connection trusts one explicitly approved group, never the
// sender's other chats. No sender is added to the normal direct-message list.
import { createHash, randomUUID } from 'node:crypto'
import { reminderText } from '../schedules.js'
import { isScheduleChange } from '../../shared/schedule.js'
import { createAutoSearchProvider } from '../../../web-search.js'
import { querySchedules } from './query-schedules.js'
import { editionQuestion, readEditions } from './edition-context.js'
import { editionRooms } from './edition-room.js'

const validBot = (rt, bot) => bot?.private === true && ['read-only', 'danger-full-access'].includes(bot.permission)
  && !rt.isMain(bot.id) && !!bot.workDir && rt.engineOfBot(bot) === 'local-codex-cli'

export function createGroupQueries(rt, connections, sendText, translate) {
  const forBot = id => Object.values(connections()).find(conn => conn.groupQuery && conn.botId === id)
  const pending = new Map()
  const waiting = new Map()
  const recent = new Map()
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
    if (!text || msg.mediaFailed || msg.images?.length || msg.files?.length) {
      await sendText(conn, chat, translate('queryText'))
      return
    }
    // Only the authenticated sender, never a name or command in the message,
    // determines ownership of a subscription. Do not expose account ids to Codex.
    const member = createHash('sha256').update(JSON.stringify([conn.id, chat.key, sender.id])).digest('hex')
    const requestId = 'im:wecom:query:' + randomUUID()
    const editions = await readEditions(rt.botOf(conn.botId).workDir, conn.id, chat.key)
    if (!ready(conn) || chat.key !== conn.groupQuery.chatKey) return
    pending.set(requestId, { conn, member, text, editions, chatKey: chat.key })
    try {
      await rt.sendUser({ sessionId: conn.botId, content: [{ type: 'text', text }], requestId, queueOnly: true })
    } catch (error) {
      pending.delete(requestId)
      throw error
    }
    setTimeout(() => pending.delete(requestId), 600_000).unref()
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
      if (request?.conn !== conn) return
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
    return jobs.filter(job => job.conn === conn && ready(conn)).map(({ member, text, editions, chatKey }) => {
      const active = () => ready(conn) && (!member || chatKey === conn.groupQuery.chatKey) && rt.chatOf(conn.botId) === sessionId
      const last = member && recent.get(member)
      const previous = last && Date.now() - last.at < 900_000 ? last.exchange : undefined
      const groupEdition = member && editionQuestion(editions, text, Date.now(), previous && last.edition)
      return {
        active, cwd: bot.workDir, permission: bot.permission, name: bot.name, instructions: bot.instructions,
        question: text, previous, groupEdition,
        failureMessage: translate('queryFailed'),
        search: rt.ctx.get?.('web')?.fetch ? async (query, signal) => {
          const result = await search.search({ query, maxResults: 8 }, signal)
          return { sources: result.sources.slice(0, 8) }
        } : undefined,
        schedules: member && !groupEdition?.editorial ? querySchedules(rt, conn, member, text, active) : undefined,
        async publish(answer) {
          if (!active()) return
          if (member) {
            const edition = groupEdition?.matches?.length ? {
              day: groupEdition.selectedIssue.day, numbers: groupEdition.matches.map(s => s.number),
            } : undefined
            recent.set(member, { at: Date.now(), exchange: [text.slice(0, 1200), answer.slice(0, 1200)], edition })
          }
          const key = conn.groupQuery.chatKey
          await sendText(conn, { key, kind: 'group', title: conn.chats[key].title }, answer)
        },
      }
    })
  }
  return { forBot, arm, bind, receive, event, take, desks }
}
