import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readChatFile, safeName } from './chat-file.ts'

test('phone joins exact bytes with one session and a stable file identity', async () => {
  const buf = Buffer.from('附件 中文 文档\n')
  const common = { hash: 'test', name: '原文 说明.md', size: buf.length, mime: 'application/octet-stream' }
  const calls: unknown[] = []
  const file = await readChatFile(async (endpoint, payload) => {
    assert.equal(endpoint, 'chat-file')
    calls.push(payload)
    return calls.length === 1 ? { ...common, data: buf.subarray(0, 6).toString('base64'), next: 6 }
      : { ...common, data: buf.subarray(6).toString('base64'), next: null }
  }, 'private', 'ref')
  assert.deepEqual(calls, [0, 6].map(offset => ({ sessionId: 'private', attachmentId: 'ref', hash: offset ? 'test' : undefined, offset })))
  assert.equal(file.name, common.name)
  assert.deepEqual(Buffer.from(file.data, 'base64'), buf)
  assert.doesNotMatch(safeName('../a%2f/../b?#'), /[/#?%]|^\./)
})

test('changed contents, incomplete or stalled responses cannot be shared', async () => {
  for (const failure of [{ next: 0 }, { hash: 'changed' }, { size: 7 }]) {
    let n = 0
    await assert.rejects(readChatFile(async () => ({
      name: 'doc.pdf', mime: 'application/octet-stream', hash: 'test', data: 'YWFh', size: 6,
      ...(n++ ? { next: null, ...failure } : { next: 3 }),
    }), 'private', 'ref'))
  }
})
