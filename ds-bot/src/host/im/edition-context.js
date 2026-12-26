// A group may have a report published by a different Bot. Only the publisher's
// opt-in, audience-bound public index can cross that boundary.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const limit = 64 * 1024
export const editionAudience = (connection, chat) => createHash('sha256')
  .update(JSON.stringify(['wecom-edition-v1', connection, chat])).digest('hex')
const day = ms => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
const validDay = text => typeof text === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(text)
  && Number.isFinite(Date.parse(text)) && day(Date.parse(text)) === text
const plain = (s, n) => typeof s === 'string' && s.trim() && Array.from(s).length <= n
  && !/[\p{Cc}\p{Cf}<>@]|(?:[a-z]+:\/\/|\/Users\/|\.dsh\/|webhook|(?:token|cookie|secret|password|key)\s*[:=])/iu.test(s)
const topics = a => Array.isArray(a) && a.length <= 20 && new Set(a).size === a.length
  && a.every(s => plain(s, 24) && /^[\p{L}\p{N} ·、&]+$/u.test(s))

function publicIssue(issue) {
  const { day, pages, sections } = issue
  if (!validDay(day) || !Number.isInteger(pages) || pages < 2 || pages > 500
    || !Array.isArray(sections) || !sections.length || !topics(sections.map(s => s.topic))) return
  const columns = []
  for (const [i, { topic, title, summary, page }] of sections.entries()) {
    const end = i + 1 < sections.length ? sections[i + 1].page - 1 : pages
    if (!plain(title, 32) || !plain(summary, 96) || !Number.isInteger(page) || page < 2 || end < page) return
    columns.push({ number: String(i + 1).padStart(2, '0'), topic, title, summary, page, end })
  }
  return { day, pages, columns }
}

export async function readEditions(cwd, connection, chat, now = Date.now()) {
  if (!cwd || !isAbsolute(cwd) || !connection || !chat) return
  let file
  try {
    file = await open(join(cwd, '.wecom-daily.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > limit || stat.nlink !== 1 || (stat.mode & 0o022)) return
    const bytes = Buffer.alloc(limit + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== stat.size) return
    const data = JSON.parse(bytes.toString('utf8', 0, bytesRead))
    const audience = editionAudience(connection, chat)
    if (data.version !== 1 || data.audience !== audience || !Array.isArray(data.issues)
      || data.issues.length < 1 || data.issues.length > 7) return
    const { from, topics: active, retired } = data.plan
    if (!validDay(from) || !topics(active) || !active.length || !topics(retired)
      || active.some(t => retired.includes(t))) return
    const issues = data.issues.map(publicIssue)
    if (issues.some((v, i) => !v || v.day > day(now) || (i && v.day >= issues[i - 1].day))) return
    const recent = issues.filter(i => i.day > day(now - 7 * 86_400_000))
    if (recent.length) return { issues: recent, plan: { from, topics: active, retired } }
  } catch {
    // Missing, stale or malformed local data cannot break unrelated mentions.
    return undefined
  } finally {
    await file?.close().catch(() => {})
  }
}

function issueFor(issues, text, today) {
  const specified = /(?:(\d{4})[-/.年])?([01]?\d)[-/.月]([0-3]?\d)(?:日|号)?(?!\d)/.exec(text)
  if (specified && (specified[1] || specified[0].includes('月') || specified[0].includes('日'))) {
    const suffix = '-' + specified[2].padStart(2, '0') + '-' + specified[3].padStart(2, '0')
    return issues.find(i => i.day.endsWith(suffix) && (!specified[1] || i.day.startsWith(specified[1])))
  }
  if (/上(?:一)?(?:期|次|份)|前一期|上个报告/.test(text)) return issues[1]
  if (/昨天|昨日|前天|前日/.test(text)) {
    const delta = /前天|前日/.test(text) ? 2 : 1
    return issues.find(i => i.day === day(Date.parse(today) - delta * 86_400_000))
  }
  if (/今天的|今日的|本日的|今[天日](?:日报|报告|第|这期)/.test(text)) return issues.find(i => i.day === today)
  return issues[0]
}

// Treat a section reference as editorial feedback, never as an implied
// permission to enumerate or change a member's subscriptions.
export function editionQuestion(index, question, now = Date.now(), previous) {
  const text = question.normalize('NFKC')
  if (/\b[a-f0-9]{8}\b/i.test(text) && /订阅|取消|退订|删除|停止|cancel|unsubscribe/i.test(text)) return
  if (/我的订阅|个人订阅|订阅列表|任务短编号|订阅编号|my subscriptions?/i.test(text)) return
  if (/订阅|定时查询|定时查|subscribe/i.test(text) && !/每日观察|栏目|第.{1,4}栏|这期/.test(text)) return
  const { plan, issues } = index ?? { issues: [] }
  const today = day(now)
  const names = plan ? [...plan.topics, ...plan.retired].filter(t => text.includes(t)) : []
  const feedback = /别发|不[要用再]发|取消|不[要用]|没[啥有什]*么?用|去[除掉]|删|停发|停掉|关掉|省掉|保留|恢复|改成|以后|多写|少写|合并|remove|omit|drop/i.test(text)
  const report = /每日观察|本群日报|群里.*日报|这份日报|日报.*[栏目]|合刊|栏目|第[零〇一二三四五六七八九十\d、和]+[栏节项页条部分]|[0-9]页|第几栏|上期|本期|这期|那期|本次报告|这份报告|长图|这份PDF|section\s*\d/i.test(text)
  const pages = [...text.matchAll(/(?:第\s*)?(\d{1,3})\s*页/g)].map(m => Number(m[1]))
  const clean = text.replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]?|\d+\s*(?::\d\d|[点时年月日号页%])|[一二三四五六七八九十]+[点时页]/g, ' ')
    .replace(/第([一二三四五六七八九])(?!十)|([一二三四五六七八九])(?=栏|项|节|[和、与][一二三四五六七八九])|(?<=[一二三四五六七八九][和、与])([一二三四五六七八九])/g,
      (_, a, b, c) => ' ' + (1 + '一二三四五六七八九'.indexOf(a || b || c)) + ' ')
  const numbers = [...clean.matchAll(/(?<![a-z0-9])(?:0?[1-9]|1\d|20)(?![a-z0-9])/ig)].map(m => m[0].padStart(2, '0'))
  const follow = previous && !names.length && !numbers.length && !pages.length && !/昨[天日]|前[天日]|上期|月\d|今[天日]的/.test(text)
    && /这俩|那俩|这两|那两|刚才那|这个栏目|这两项|那就不|刚说的|这几个|这些栏目/.test(text)
  const editorial = !!follow || report || !!pages.length || (feedback && (!!names.length || !!numbers.length))
  if (!index && !(editorial && (report || /0[1-9](?!\d)/.test(clean)))) return
  const issue = follow ? issues.find(i => i.day === previous.day) : issueFor(issues, text, today)
  // Ordinary mentions still get a compact table of contents. This lets the
  // model understand indirect references that the scheduling guard missed.
  if (!editorial && !names.length && !/0[1-9](?!\d)/.test(clean)) {
    return { editorial: false, today, plan, latest: { day: issues[0].day,
      columns: issues[0].columns.map(({ number, topic, title, page }) => ({ number, topic, title, page })),
    } }
  }
  const requested = follow ? previous.numbers : [...new Set(numbers)]
  const matches = (issue?.columns ?? []).filter(s => requested.includes(s.number) || names.includes(s.topic)
    || pages.some(page => s.page <= page && page <= s.end))
  return {
    editorial, today, plan, selectedIssue: issue ?? null, requested, pages,
    matches: matches.map(s => ({ number: s.number, topic: s.topic })),
    recent: issues.map(i => ({ day: i.day, order: i.columns.map(s => s.topic) })),
  }
}
