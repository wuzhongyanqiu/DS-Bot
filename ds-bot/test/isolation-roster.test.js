import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    hidden: { id: 'hidden', name: 'Hidden', sessionId: 'hidden', createdAt: 2, isolation: true },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-iso-roster-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup() {} } }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  // The first state read loads the roster.
  await rt.teamTools.find(d => d.name === 'list_bots')?.execute({}, { agent: { id: 'chief' } })
  const state = async headers => (await (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    headers,
    body: JSON.stringify({ endpoint: 'state', payload: {} }),
  }))).json()).value
  return { state, stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) } }
}

test('the browser roster keeps isolation-space Bots', async (t) => {
  const { state, stop } = await start()
  t.after(stop)
  const value = await state({ cookie: 'session=abc' })
  assert.deepEqual(value.bots.map(bot => bot.id).sort(), ['chief', 'hidden'])
})

test('a caller without a session cookie (the platform connector) gets no isolation-space Bot', async (t) => {
  const { state, stop } = await start()
  t.after(stop)
  const value = await state({})
  assert.deepEqual(value.bots.map(bot => bot.id), ['chief'])
  assert.ok(!value.mainBotIds.includes('hidden'))
})
