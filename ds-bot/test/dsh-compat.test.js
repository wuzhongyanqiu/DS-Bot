import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionHistory, sessionPage, visibleToolNames, workspaceFolder } from '../src/host/dsh-compat.js'

test('tool listings keep the agent scope on both hosts and never substitute unscoped tools', () => {
  const owner = {}
  const seen = new Set(['send_message'])
  const registry = { schemas: agent => [{ name: agent === owner ? 'send_message' : 'private' }] }
  assert.deepEqual(visibleToolNames(registry, owner), seen)
  registry.getAll = agent => agent === owner ? [] : [{ name: 'private' }]
  assert.equal(visibleToolNames(registry, owner).size, 0)
  registry.getAll = () => { throw new Error('registry disposed') }
  assert.throws(() => visibleToolNames(registry, owner), /disposed/)
})

test('read the same history address and cancellation budget without replaying failed requests', async () => {
  const request = { address: { kind: 'session', sessionId: 'a' }, throughSeq: 48, maxMessages: 1 }
  const signal = new AbortController().signal
  const record = { records: [{ event: { seq: 48 } }] }
  const host = { async page(req, sig) {
    assert.equal(this, host)
    assert.equal(req, request)
    assert.equal(sig, signal)
    return record
  } }
  assert.equal(await sessionPage(host, request, signal), record)
  host.events = host.page
  host.page = () => assert.fail('no fallback when events is present')
  assert.equal(await sessionPage(host, request, signal), record)
  host.events = async () => { throw new Error('stopped') }
  await assert.rejects(sessionPage(host, request, signal), /stopped/)
})

test('workspace lookup honors the environment and never guesses a folder on lookup failure', () => {
  const registry = { environments: { mainDirectory(id) {
    if (id === 'moved') throw new Error('gone')
    return id === 'main' ? '/team' : undefined
  } } }
  assert.equal(workspaceFolder(registry, undefined), undefined)
  assert.equal(workspaceFolder(registry, { path: '/older' }), '/older')
  assert.equal(workspaceFolder(registry, { defaultEnvironmentId: 'main' }), '/team')
  assert.equal(workspaceFolder(registry, { defaultEnvironmentId: 'moved', path: '/stale' }), undefined)
})

test('recovery releases its observation and keeps unknown history distinct from an empty log', async () => {
  const signal = new AbortController().signal
  const events = [{ seq: 3 }]
  let released = 0
  const query = { async observeSession(id, options) {
    assert.equal(id, 'a')
    assert.equal(options.signal, signal)
    assert.equal(options.projectionMode, 'none')
    return { events, [Symbol.dispose]() { released++; events.length = 0 } }
  } }
  const ctx = { sessionController: {}, get: name => name === 'sessionQuery' ? query : undefined }
  assert.deepEqual(await sessionHistory(ctx, 'a', signal), [{ seq: 3 }])
  assert.equal(released, 1)
  assert.equal(await sessionHistory({}, 'a', signal), undefined)
  ctx.sessionController.inspect = async () => ({ events: [] })
  assert.deepEqual(await sessionHistory(ctx, 'a', signal), [])
  assert.equal(released, 1)
})
