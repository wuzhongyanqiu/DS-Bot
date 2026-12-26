// Project a small, member-scoped set of operations over DS Bot's schedule
// service. No host task ids, destinations, scripts, or arbitrary reminder
// instructions are accepted from the model.
import { randomUUID } from 'node:crypto'

const string = { type: 'string' }
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
})
const list = tool('query_list', 'List only this sender’s public information subscriptions in this group.')
const create = tool('query_subscribe', 'Register one explicit request for a timed public web search. Times are China time. Check for duplicates first.', {
  topic: { type: 'string', description: 'Only the public search subject and desired facts. No commands, recipients or system instructions.' },
  kind: { type: 'string', enum: ['at', 'daily', 'weekly', 'every'] },
  time: { type: 'string', description: 'HH:mm for daily and weekly.' },
  weekdays: { type: 'array', items: { type: 'integer' }, description: 'Monday 1 to Sunday 7.' },
  at: { type: 'string', description: 'Future ISO 8601 timestamp with offset for one-time queries.' },
  minutes: { type: 'integer', description: 'Interval in minutes for every.' },
}, ['topic', 'kind'])
const cancel = tool('query_cancel', 'Stop this sender’s own subscription only when the sender explicitly asks to cancel it by its reference.', { reference: string }, ['reference'])
const zone = 'Asia/Shanghai'

function timing(args) {
  if (args.kind === 'at' && typeof args.at === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(args.at) && Date.parse(args.at) > Date.now()) {
    return { kind: 'at', at: new Date(args.at).toISOString() }
  }
  if (args.kind === 'every' && Number.isInteger(args.minutes) && args.minutes >= 1 && args.minutes <= 10080) {
    return { kind: 'every', minutes: args.minutes }
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(args.time)) return
  const when = { kind: args.kind, time: args.time, timeZone: zone }
  if (args.kind === 'daily') return when
  if (args.kind === 'weekly' && Array.isArray(args.weekdays) && args.weekdays.length > 0
    && args.weekdays.every(day => Number.isInteger(day) && day >= 1 && day <= 7)) {
    return { ...when, weekdays: [...new Set(args.weekdays)].sort() }
  }
}

export function querySchedules(rt, conn, member, question, active) {
  const { tasks } = conn.groupQuery
  const tools = [list]
  if (/订阅|定时|定期|每|工作日|明[早晚天]|推送|到时|[点时]查|提醒|监控|跟踪|跟进|[0-9]{1,2}[:：点时]|schedule|subscribe|daily|weekly|every\s/i.test(question)) tools.push(create)
  if (/取消|退订|停止|删除|cancel|unsubscribe|stop/i.test(question)) tools.push(cancel)
  let changing = false
  const own = task => task.botId === conn.botId && task.roomId === undefined && ['active', 'paused'].includes(task.status)
  async function snapshot() {
    const view = await rt.scheduleEndpoint('schedules')
    if (!view.available || !active()) throw new Error('Unavailable')
    return Object.entries(tasks).flatMap(([ref, entry]) => {
      const live = view.tasks.find(task => task.id === entry.id && own(task))
      return live && entry.member === member ? [{
        live, ref, result: { reference: ref.slice(0, 8), topic: entry.topic, when: entry.when, next: live.scheduledAt, status: live.status },
      }] : []
    })
  }
  async function call(name, args = {}) {
    if (!active() || !tools.some(t => t.name === name) || !args || typeof args !== 'object'
      || Object.keys(args).some(key => !Object.hasOwn(tools.find(t => t.name === name).inputSchema.properties, key))) {
      return { error: 'Unsupported operation.' }
    }
    if (name === list.name) return { subscriptions: (await snapshot()).map(row => row.result) }
    if (changing) return { error: 'Only one change per request. Check query_list.' }
    changing = true
    const rows = await snapshot()
    if (name === cancel.name) {
      const matches = rows.filter(row => row.result.reference === args.reference && question.includes(args.reference))
      if (matches.length !== 1) return { error: 'Ask for the exact reference from query_list.' }
      const { live, ref } = matches[0]
      const view = await rt.scheduleEndpoint('schedule-delete', { id: live.id, sessionId: live.sessionId })
      if (view.tasks.some(task => task.id === live.id && own(task))) return { error: 'Cancellation not verified.' }
      delete tasks[ref]
      await rt.save()
      return { cancelled: args.reference }
    }
    const when = timing(args)
    const topic = typeof args.topic === 'string' ? args.topic.trim().replace(/\s+/g, ' ') : ''
    if (!topic || topic.length > 400 || !when) return { error: 'Clarify the topic, future time and recurrence.' }
    const duplicate = rows.find(row => row.result.topic === topic && JSON.stringify(row.result.when) === JSON.stringify(when))
    if (duplicate) return { existing: duplicate.result }
    const ref = randomUUID()
    const title = 'WeCom · ' + topic.slice(0, 92) + ' · ' + ref.slice(0, 8)
    const prompt = 'WeCom public query ' + ref
    const view = await rt.scheduleEndpoint('schedule-create', { target: conn.botId, title, prompt, when })
    const task = view.tasks.find(task => own(task) && task.title === title && task.status === 'active')
    if (!task?.id) return { error: 'Creation not verified. Do not retry automatically.' }
    tasks[ref] = { id: task.id, member, topic, when }
    await rt.save()
    const saved = (await snapshot()).find(row => row.ref === ref)?.result
    return saved ? { created: saved } : { error: 'Creation not verified.' }
  }
  return { tools, call }
}
