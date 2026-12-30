// In a Bot's private chat a user steer must reach the Bot at once, not at the
// next slow step boundary. Codex can yield the DSH step while keeping its
// own turn and all its work running. For other agents:
//  - a foreground shell call detaches into the jobs registry on a steer and
//    returns DSH's promoted result, so the step ends while the command runs on;
//  - a running model call is cancelled (hook reason) and the steer is moved to
//    the front of next-turn, so a fresh turn claims it at once.
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { STEER_CUT } from './constants.js'

const SHELL_TOOLS = ['pwsh', 'bash']
const STEER_GRACE_MS = 1000

export function install(rt) {
  const ctx = rt.ctx
  let jobs
  const attachJobs = (sub) => {
    const own = sub.jobs
    jobs = own
    sub.effect(() => () => { if (jobs === own) jobs = undefined }, 'ds-bot: jobs service')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['jobs'], attachJobs)
  else if (ctx.get?.('jobs') !== undefined) attachJobs({ jobs: ctx.get('jobs'), effect: (execute, label) => ctx.effect(execute, label) })

  const privateOf = (sessionId) => sessionId !== undefined && rt.chatOwners.has(sessionId) && !rt.groupOwners.has(sessionId)
  const liveAgent = (sessionId) => ctx.get('agents')?.get(sessionId)

  // Per-session state kept by the session/event listener below.
  const state = new Map()
  const stateOf = (id) => {
    let entry = state.get(id)
    if (entry === undefined) state.set(id, entry = { phase: 'boundary', jobsByCall: new Map(), jobWaiters: new Map(), steerWaiters: new Set(), killedJobs: new Set(), cutting: false })
    return entry
  }
  const isUserSteer = (event) => event?.data?.target === 'next-step'
    && (event.data.inserted ?? []).some(message => message?.source?.kind === 'user')
  const wake = (set, value) => { const waiters = [...set]; set.clear(); for (const fn of waiters) fn(value) }

  // Recheck at consumption, not just at notification: the user can withdraw
  // the input or the loop can already have claimed it by the time drain wakes.
  rt.hasPrivateSteer = (id) => privateOf(id) && rt.readOnly?.() === undefined
    && ![...(rt.switchJobs?.() ?? [])].some(job => job?.botId === rt.chatOwners.get(id) && job.roomId === undefined)
    && (liveAgent(id)?.inbox?.nextStep ?? []).some(message => message?.source?.kind === 'user')

  rt.privateSteers = id => rt.hasPrivateSteer(id)
    ? liveAgent(id).inbox.nextStep.filter(message => message.source?.kind === 'user') : []

  // An engine may answer while the DSH loop is executing a tool. The
  // preview ends as soon as the normal, persisted stream takes over. Keep
  // the content out of the global work summary and out of hidden turns.
  const previews = new Map()
  rt.steerPreviews = () => Object.fromEntries([...previews].map(([id, p]) => [id, p.attemptId + ':' + p.text.length]))
  rt.steerPreview = id => previews.get(id)?.text
  rt.showSteer = (id, text) => {
    const turn = rt.live.get(id)?.turn
    if (!privateOf(id) || turn === undefined || (rt.state?.exchangeTurns?.[id] ?? []).includes(turn)) return
    const botId = rt.chatOwners.get(id)
    const view = previews.get(id) ?? { attemptId: randomUUID(), text: '' }
    const address = { sessionId: id, botId, attemptId: view.attemptId }
    if (!previews.has(id)) rt.publishFeed?.('stream', { ...address, phase: 'start' })
    const delta = (view.text ? '\n\n' : '') + (rt.redactSecrets?.(text) ?? text)
    view.text += delta
    previews.set(id, view)
    rt.publishFeed?.('stream', { ...address, text: delta })
  }

  // A user steer into a private chat must cut a running model call. The check runs
  // off the event that queued it, never inside the append that emitted the event.
  const maybeCut = (id) => {
    const entry = rt.live.get(id)
    const agent = liveAgent(id)
    if (!privateOf(id) || rt.readOnly?.() !== undefined || entry === undefined || agent === undefined) return
    if ([...(rt.switchJobs?.() ?? [])].some(job => job?.botId === rt.chatOwners.get(id) && job.roomId === undefined)) return
    // Never interrupt a Codex turn to steer it, including during startup or
    // while a team call is settling. The inbox remains the sole input owner.
    if (rt.wakeCodexStep?.(id)) return
    const track = stateOf(id)
    if (track.phase !== 'model' || track.cutting) return
    if (entry.turn === undefined || (entry.calls?.size ?? 0) > 0 || agent.status !== 'running') return
    const nextStep = agent.inbox?.nextStep ?? []
    const last = [...nextStep].reverse().find(message => message?.source?.kind === 'user')
    if (last === undefined) return
    track.cutting = true
    rt.markSteerCut(id)
    agent.inbox.remove(last.id)
    agent.cancel({ kind: 'hook', reason: STEER_CUT }, { keepInbox: true })
    agent.send(last, 'next-turn', true)
    if (agent.inbox.nextTurn[0]?.id !== last.id) {
      agent.inbox.remove(last.id)
      agent.inbox.prepend('next-turn', last)
    }
  }
  const scheduleCut = (id) => { queueMicrotask(() => maybeCut(id)) }

  // Keep user and background input FIFO within each group. Splice the inbox
  // once so the new order is recorded with the same message identities.
  function prioritizeMainInbox(id) {
    const inbox = liveAgent(id)?.inbox
    if (!privateOf(id) || !rt.isMain(rt.chatOwners.get(id)) || typeof inbox?.splice !== 'function' || rt.readOnly?.() !== undefined) return
    const pending = inbox.nextTurn
    const firstBackground = pending.findIndex(message => message.source?.kind !== 'user')
    if (firstBackground < 0) return
    const tail = pending.slice(firstBackground)
    const user = tail.filter(message => message.source?.kind === 'user')
    if (user.length === 0) return
    const background = tail.filter(message => message.source?.kind !== 'user')
    inbox.splice('next-turn', firstBackground, tail.length, [...user, ...background])
  }

  // Renders one jobs.read() result the way tool-jobs' renderModelDelta does:
  // stdout and unlabeled chunks joined, then a [stderr] section, then a
  // dropped-output note when the ring lost bytes.
  const renderJobRead = (read) => {
    const visible = (read.chunks ?? []).filter(chunk => chunk?.channel !== 'log')
    const out = visible.filter(chunk => chunk.channel !== 'stderr').map(chunk => chunk.text ?? '').join('')
    const err = visible.filter(chunk => chunk.channel === 'stderr').map(chunk => chunk.text ?? '').join('')
    const separator = out.length > 0 && !out.endsWith('\n') ? '\n' : ''
    const body = out + (err.length > 0 ? `${separator}[stderr]\n${err}` : '')
    const spillPaths = read.job?.output?.spillPaths ?? []
    if (read.lossy !== true && !visible.some(chunk => chunk.gapBefore === true)) return body
    const notice = `[some output was dropped from memory; full output: ${spillPaths.length > 0 ? spillPaths.join(', ') : '(unavailable)'}]`
    return `${body}${body.length > 0 && !body.endsWith('\n') ? '\n' : ''}${notice}`
  }

  const noticeOf = (name, command, text) => createUserMessage({
    content: [{ type: 'text', text }],
    // Same source as DSH's job-completion notice so every chat renders it the
    // same way, and DS Bot's routing ignores it.
    source: { kind: 'tool-jobs', form: 'notice', summary: boundContextSummary(`${name} ${command} …`) },
  })

  const detachAfter = (jobId, args, exec, def, native, label) => {
    const id = exec.agent.id
    const command = args?.command ?? ''
    native.then(value => {
      const track = stateOf(id)
      if (track.killedJobs.delete(jobId) || liveAgent(id) !== exec.agent) return
      const deliver = (text) => {
        const message = noticeOf(label, command, text)
        if (exec.agent.status === 'idle') return exec.agent.followup(message)
        return exec.agent.inject(message)
      }
      if (value?.kind === 'promoted') {
        // The native timeout passed after the detach; the job stays registered
        // and tool-jobs will notify on settle.
        if (typeof value.output === 'string' && value.output !== '') {
          return deliver(`background job ${jobId} (${label}: ${command}) is still running. Output since your last read:\n${value.output}`)
        }
        return
      }
      const rendered = (def.output?.render?.(args, value) ?? [])
        .map(block => block?.text ?? '')
        .filter(text => text !== '')
        .join('\n')
      return deliver(`background job ${jobId} (${label}: ${command}) finished:\n${rendered}`)
    }, error => {
      const track = stateOf(id)
      if (track.killedJobs.delete(jobId) || liveAgent(id) !== exec.agent) return
      const message = noticeOf(label, command, `background job ${jobId} (${label}: ${command}) failed: ${error?.message ?? String(error)}`)
      if (exec.agent.status === 'idle') return exec.agent.followup(message)
      return exec.agent.inject(message)
    })
  }

  const shadowed = new WeakSet()
  const formatWarned = new Set()
  const shadowShell = (agent, name) => {
    if (typeof ctx.tools?.get !== 'function') return
    const def = ctx.tools.get(name, agent)
    if (def === undefined) return
    const promoted = (def.output?.schema?.oneOf ?? []).find(variant => variant?.properties?.kind?.const === 'promoted')
    if (typeof def.output?.render !== 'function'
      || promoted?.properties?.cwd === undefined || promoted?.properties?.jobId === undefined
      || promoted?.properties?.timeoutMs === undefined || promoted?.properties?.output === undefined) {
      if (!formatWarned.has(name)) {
        formatWarned.add(name)
        rt.warn('ds-bot: %s has no promoted result format; its calls keep the step boundary', name)
      }
      return
    }
    shadowed.add(agent)
    const lift = agent.ctx.tools.register({
      ...def,
      execute: async (args, exec) => {
        const native = def.execute(args, exec)
        const sessionId = exec.agent?.id
        if (args?.run_in_background === true || jobs === undefined || sessionId === undefined
          || !privateOf(sessionId)) return native
        const track = stateOf(sessionId)
        const startedAt = Date.now()
        let steerResolve
        let jobResolve
        let graceTimer
        try {
          // A user steer ends the wait: first for the steer event itself, then a
          // short grace for a fast command, then for the job id the native call
          // registers (it may not exist yet while approval is pending).
          const steerSeen = () => {
            if ((exec.agent.inbox?.nextStep ?? []).some(message => message?.source?.kind === 'user')) return Promise.resolve('steered')
            return new Promise(resolve => { steerResolve = resolve; track.steerWaiters.add(resolve) }).then(() => 'steered')
          }
          const first = await Promise.race([native, steerSeen()])
          if (first !== 'steered') return await native
          const graced = await Promise.race([native, new Promise(resolve => { graceTimer = setTimeout(() => resolve('grace'), STEER_GRACE_MS) })])
          if (graced !== 'grace') return await native
          const known = track.jobsByCall.get(exec.callId)
          const jobWait = known !== undefined ? Promise.resolve(known) : new Promise(resolve => {
            jobResolve = resolve
            const set = track.jobWaiters.get(exec.callId) ?? new Set()
            track.jobWaiters.set(exec.callId, set)
            set.add(resolve)
          })
          const settled = await Promise.race([native.then(() => 'native'), jobWait.then(() => 'job')])
          if (settled !== 'job') return await native
        } catch {
          // A native rejection before or after the steer propagates unchanged.
          return await native
        } finally {
          if (steerResolve !== undefined) track.steerWaiters.delete(steerResolve)
          if (jobResolve !== undefined) {
            const set = track.jobWaiters.get(exec.callId)
            set?.delete(jobResolve)
            if (set?.size === 0) track.jobWaiters.delete(exec.callId)
          }
          clearTimeout(graceTimer)
        }
        const jobId = track.jobsByCall.get(exec.callId)
        let read
        try {
          read = jobs.read(jobId, sessionId)
        } catch {
          return await native
        }
        const status = read?.job?.status
        if (status === 'completed' || status === 'killed' || status === 'failed') return await native
        detachAfter(jobId, args, exec, def, native, name)
        const base = rt.sessionFolder?.(exec.agent.session)
        const cwd = args?.workdir === undefined ? (base ?? '')
          : !isAbsolute(args.workdir) && base !== undefined ? resolve(base, args.workdir) : args.workdir
        return { kind: 'promoted', cwd, jobId, timeoutMs: Date.now() - startedAt, output: renderJobRead(read) }
      },
    })
    // tools.js keeps this with the Session's scope; unmarking lets a later
    // scope register the shadow again.
    return () => { shadowed.delete(agent); lift?.() }
  }
  rt.shadowShells = (agent) => {
    if (agent === undefined || !rt.isBotSession(agent.session?.id)) return
    if (shadowed.has(agent) || typeof agent.ctx?.tools?.register !== 'function') return
    const disposers = []
    for (const name of SHELL_TOOLS) {
      try {
        const lift = shadowShell(agent, name)
        if (typeof lift === 'function') disposers.push(lift)
      } catch (error) {
        rt.warn('ds-bot: shadowing %s failed: %s', name, error)
      }
    }
    return disposers
  }

  // The model stream has already closed during a bridged tool. Listen to
  // the loop's own cancel signal so Stop need not wait for tool/result.
  ctx.on('agent/pre-step', ({ agent, signal }, next) => {
    const id = agent.id
    if (signal && privateOf(id)) {
      const track = stateOf(id)
      if (!track.detachStop) {
        const stop = () => {
          if (signal.reason?.kind === 'user' && track.phase === 'tools') rt.endCodexStep?.(id)
        }
        signal.addEventListener('abort', stop, { once: true })
        track.detachStop = () => signal.removeEventListener('abort', stop)
      }
    }
    return next()
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined || !privateOf(id)) return
    const track = stateOf(id)
    if (previews.has(id) && ['step/start', 'turn/end', 'turn/start'].includes(event.type)) {
      const { attemptId } = previews.get(id)
      previews.delete(id)
      rt.publishFeed?.('stream', { sessionId: id, botId: rt.chatOwners.get(id), attemptId, phase: 'end' })
    }
    switch (event.type) {
      case 'step/start': {
        track.phase = 'model'
        const agent = liveAgent(id)
        if ((agent?.inbox?.nextStep ?? []).some(message => message?.source?.kind === 'user')) scheduleCut(id)
        break
      }
      case 'assistant/message':
        track.phase = 'tools'
        break
      case 'step/end':
      case 'turn/start':
      case 'turn/end':
        track.detachStop?.()
        track.detachStop = undefined
        if (event.type === 'turn/end' && event.data?.reason?.kind !== 'completed') rt.endCodexStep?.(id)
        track.phase = 'boundary'
        track.cutting = false
        break
      case 'job/registered': {
        const callId = event.data?.toolCall?.callId
        if (callId !== undefined) {
          track.jobsByCall.set(callId, event.data.jobId)
          const set = track.jobWaiters.get(callId)
          if (set !== undefined) { track.jobWaiters.delete(callId); wake(set, event.data.jobId) }
        }
        break
      }
      case 'job/settled':
        if (event.data?.toolCall?.callId !== undefined) track.jobsByCall.delete(event.data.toolCall.callId)
        break
      case 'tool/call': {
        if (event.data?.name === 'job_kill') {
          try {
            const parsed = JSON.parse(event.data.arguments ?? '{}')
            if (parsed.job_id !== undefined) track.killedJobs.add(parsed.job_id)
          } catch { /* unparseable args carry no kill target */ }
        }
        break
      }
      case 'agent/inbox/spliced':
        if (isUserSteer(event)) {
          wake(track.steerWaiters, true)
          scheduleCut(id)
        }
        if (event.data?.target === 'next-turn' && rt.isMain?.(rt.chatOwners.get(id))
          && (event.data.inserted ?? []).some(message => message.source?.kind === 'user')) {
          queueMicrotask(() => prioritizeMainInbox(id))
        }
        break
    }
  })
}
