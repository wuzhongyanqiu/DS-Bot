// Exercise the real agent loop and session data service for the installed
// DSH. Keep the old constructors for the team's earlier 0.2 runtime.
import { Context } from '@deepseek-ai/cordis'
import * as fixtures from '@deepseek-ai/dsh-agent-loop-testkit'
import * as sessions from '@deepseek-ai/dsh-session'

export function makeAgent(ctx, id, options) {
  return typeof fixtures.createTestAgent === 'function'
    ? fixtures.createTestAgent(ctx, id, options)
    : ctx.agentLoop.create(id, options)
}

export async function makeSession(t, id, events, header) {
  if (typeof fixtures.createUnpublishedSession !== 'function') return sessions.Session.create(id, events)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(fixtures.MemorySessionDataService)
  const options = { id: sessions.SessionId(id), header }
  return events === undefined
    ? fixtures.createUnpublishedSession(ctx, options)
    : fixtures.replaySessionFixture(ctx, { ...options, events, eventState: 'snapshot' })
}
