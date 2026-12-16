import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { install } from '../src/host/models.js'

const route = 'local-codex-cli'
const model = 'sample-codex'
const ref = `${route}/${model}`

function runtime(localAgents, levels) {
  const bot = { id: 'bot', model: ref, effort: 'low' }
  const selected = []
  let starts = 0
  const rt = {
    state: { localAgents, bots: { bot } },
    chatOf: () => 'private', groupSessionsOf: () => ['group'],
    save: async () => {}, isLocalAgentRoute: name => name === route,
  }
  const adapter = new LocalAgentAdapter({
    rt, usedModels: () => [model], customAgents: () => [], probeCwd: () => '.',
    spawnEngine: () => {
      starts += 1
      return {
        async listModels() {
          if (levels === undefined) throw new Error('unavailable')
          return [{ id: model, reasoning: { efforts: levels.map(id => ({ id, name: id })) } }]
        },
      }
    },
  })
  rt.ctx = {
    llm: {
      listProviders: () => [{ id: route }],
      listModels: provider => adapter.listModels(provider),
      resolveModelInfo: (provider, id) => adapter.resolveModel(provider, id),
    },
    sessionController: { async selectModel(selection) { selected.push(selection) } },
  }
  install(rt)
  return { adapter, starts: () => starts, rt, bot, selected }
}

test('Codex restores validated effort after restart in private and group chats without starting a CLI', async () => {
  const state = { sessions: {}, custom: [] }
  const setup = runtime(state, ['low', 'high'])
  await setup.adapter.probeModels(route)
  const next = runtime(structuredClone(state))
  await next.rt.catalog()
  await next.rt.applyModel(next.bot)
  assert.equal(next.starts(), 0)
  assert.equal(next.bot.appliedEffort, 'low')
  assert.deepEqual(next.selected.map(item => [item.sessionId, item.reasoningEffort]), [['private', 'low'], ['group', 'low']])
  assert.equal((await next.adapter.resolveModel(route, 'default')).reasoning, undefined)
  assert.equal((await next.adapter.resolveModel('local-claude-code', model)).reasoning, undefined)
  assert.equal((await next.adapter.resolveModel(route, 'other')).reasoning, undefined)
  delete next.bot.effort
  await next.rt.applyModel(next.bot)
  assert.equal(next.selected.at(-1).reasoningEffort, undefined)
})

test('failed Codex discovery keeps known levels and a successful refresh replaces them', async () => {
  const state = { sessions: {}, custom: [] }
  const setup = runtime(state, ['low', 'high'])
  await setup.adapter.probeModels(route)
  const retry = runtime(state)
  await retry.adapter.probeModels(route)
  assert.deepEqual((await retry.adapter.resolveModel(route, model)).reasoning.efforts.map(e => e.id), ['low', 'high'])
  const updated = runtime(state, ['high'])
  await updated.adapter.probeModels(route)
  const next = runtime(structuredClone(state))
  await next.rt.applyModel(next.bot)
  assert.equal(next.bot.appliedEffort, undefined)
  assert.deepEqual((await next.adapter.resolveModel(route, model)).reasoning.efforts.map(e => e.id), ['high'])
})
