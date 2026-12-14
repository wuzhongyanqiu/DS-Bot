import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import {
  MAX_IMAGE_BYTES,
  normalizeInlineImage,
  toAcpBlocks,
  toClaudeContent,
  toCodexInput,
} from '../src/host/local-agents/images.js'
import { historyEntry } from '../src/host/parts.js'

const TINY_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const TINY_PNG_B64 = TINY_PNG_BYTES.toString('base64')
const TINY_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString('base64')

async function collect(stream) {
  const out = { text: '', calls: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

// In-memory stub engine that records exact prompt()/steer() wire calls for any engine kind.
function makeRecordingEngine(kind, { onPrompt } = {}) {
  const prompts = []
  const steers = []
  const sessions = new Map()
  return {
    prompts,
    steers,
    async open(dshSessionId) {
      const queue = []
      const waiters = []
      const push = (event) => {
        const w = waiters.shift()
        if (w) w(event)
        else queue.push(event)
      }
      const session = {
        dshSessionId,
        acpSessionId: kind === 'acp' ? `acp-${dshSessionId}` : undefined,
        threadId: kind === 'codex' ? `thr-${dshSessionId}` : undefined,
        cliSessionId: kind === 'claude' ? `cl-${dshSessionId}` : undefined,
        dead: false,
        push,
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(resolve => waiters.push(resolve))),
      }
      sessions.set(dshSessionId, session)
      return session
    },
    async prompt(session, blocks, opts) {
      prompts.push({ sessionId: session.dshSessionId, blocks, opts })
      if (onPrompt) {
        await onPrompt(session, blocks, opts)
        return
      }
      session.push({ type: 'text', text: `got ${blocks.length} blocks` })
      session.push({ type: 'done', reason: 'stop' })
    },
    async steer(session, input) {
      steers.push({ sessionId: session.dshSessionId, input })
    },
    forget(id) { sessions.delete(id) },
    async close() {},
  }
}

function makeAdapter(t, { kind = 'acp', engine, readImage, maxImageBytes } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-img-'))
  const records = {}
  const driver = engine ?? makeRecordingEngine(kind)
  const route = kind === 'codex' ? 'local-codex-cli' : kind === 'claude' ? 'local-claude-code' : 'local-agy-cli'
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: () => driver,
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    readImage,
    maxImageBytes,
    toolsFor: () => [],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true })
  })
  const opts = (sessionId, messages) => ({
    provider: route,
    model: 'default',
    sessionId,
    messages,
    tools: [],
    signal: AbortSignal.timeout(30_000),
  })
  return { adapter, driver, opts, records }
}

// =============================================================================
// 1. Wire-format conversion & safety guards (images.js + ACP/Codex/Claude)
// =============================================================================

test('toAcpBlocks strips data URI prefix into pure base64 + mimeType and handles bad/oversized/unsupported inputs', () => {
  const converted = toAcpBlocks([
    { type: 'text', text: 'check screenshot' },
    { type: 'image', url: `data:image/jpg;base64,${TINY_JPEG_B64}` },
    { type: 'image', mediaType: 'image/png', data: TINY_PNG_B64 },
    { type: 'image', mediaType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64'), name: 'bad.svg' },
    { type: 'image', mediaType: 'image/png', data: 'not!!valid!!base64', name: 'corrupt.png' },
    { type: 'image', mediaType: 'image/png', data: Buffer.alloc(64).toString('base64'), name: 'big.png' },
  ], { maxBytes: 32 })

  assert.deepEqual(converted[0], { type: 'text', text: 'check screenshot' })
  assert.deepEqual(converted[1], { type: 'image', mimeType: 'image/jpeg', data: TINY_JPEG_B64 })
  assert.deepEqual(converted[2], { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 })
  assert.equal(converted[3].type, 'text')
  assert.match(converted[3].text, /bad\.svg.*unsupported image type/)
  assert.equal(converted[4].type, 'text')
  assert.match(converted[4].text, /corrupt\.png.*invalid base64/)
  assert.equal(converted[5].type, 'text')
  assert.match(converted[5].text, /big\.png.*exceeds/)

  // Agent without promptCapabilities.image degrades gracefully to text placeholder.
  const noVision = toAcpBlocks([{ type: 'image', mimeType: 'image/png', data: TINY_PNG_B64, name: 'err.png' }], { supportsImage: false })
  assert.equal(noVision.length, 1)
  assert.equal(noVision[0].type, 'text')
  assert.match(noVision[0].text, /does not accept image prompts/)
})

test('toCodexInput emits data URLs for base64 images and preserves https URLs', () => {
  const input = toCodexInput([
    { type: 'text', text: 'inspect' },
    { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
    { type: 'image', url: 'https://example.com/a.png' },
  ])
  assert.deepEqual(input, [
    { type: 'text', text: 'inspect' },
    { type: 'image', url: `data:image/png;base64,${TINY_PNG_B64}` },
    { type: 'image', url: 'https://example.com/a.png' },
  ])
})

test('toClaudeContent emits Anthropic base64 source blocks', () => {
  const content = toClaudeContent([
    { type: 'text', text: 'analyze' },
    { type: 'image', url: `data:image/png;base64,${TINY_PNG_B64}` },
  ])
  assert.deepEqual(content, [
    { type: 'text', text: 'analyze' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
  ])
})

test('normalizeInlineImage rejects oversized payloads beyond MAX_IMAGE_BYTES', () => {
  const res = normalizeInlineImage({ type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 }, { maxBytes: 4 })
  assert.equal(res.ok, false)
  assert.match(res.reason, /exceeds/)
  assert.equal(MAX_IMAGE_BYTES, 20 * 1024 * 1024)
})

// =============================================================================
// 2. LocalAgentAdapter: pure-image, mixed, replay, queue/drain, steer, fallback
// =============================================================================

test('adapter forwards pure-image user message on Turn 1 (replay) even with trailing time-context, and on Turn 2 (delta)', async (t) => {
  const { adapter, driver, opts } = makeAdapter(t, {
    kind: 'acp',
    readImage: async (ref) => ({ data: new Uint8Array(TINY_PNG_BYTES), ref }),
  })
  const m1 = {
    id: 'm1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'image', attachment: { attachmentId: 'sha256:111122223333', mediaType: 'image/png', name: 'shot1.png' } }],
  }
  const clock = {
    id: 'm-clk',
    role: 'user',
    source: { kind: 'time-context' },
    content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: 2026-12-14T17:30:00+08:00' }],
  }
  const r1 = await collect(adapter.stream(opts('s1', [m1, clock])))
  assert.equal(r1.finish.kind, 'stop')
  assert.equal(driver.prompts.length, 1)
  const img1 = driver.prompts[0].blocks.find(b => b.type === 'image')
  assert.ok(img1, 'Turn 1 replay must include the pure-image block')
  assert.equal(img1.mimeType, 'image/png')
  assert.equal(img1.data, TINY_PNG_B64)

  // Turn 2: delta with PURE IMAGE ONLY (zero text!) — must NOT be filtered out by visibleText!
  const m2 = {
    id: 'm2',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'image', attachment: { attachmentId: 'sha256:444455556666', mediaType: 'image/png', name: 'shot2.png' } }],
  }
  const r2 = await collect(adapter.stream(opts('s1', [m1, clock, { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, m2])))
  assert.equal(r2.finish.kind, 'stop')
  assert.equal(driver.prompts.length, 2)
  assert.deepEqual(driver.prompts[1].blocks, [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_B64, name: 'shot2.png' }])
})

test('adapter forwards mixed text+image, degrades unreadable/offloaded/oversized images safely, and still drops blank text without images', async (t) => {
  const { adapter, driver, opts } = makeAdapter(t, {
    kind: 'acp',
    maxImageBytes: 24,
    readImage: async (ref) => {
      if (ref.attachmentId === 'sha256:good0001') return { data: new Uint8Array(TINY_PNG_BYTES), ref }
      if (ref.attachmentId === 'sha256:huge0002') return { data: new Uint8Array(64), ref }
      throw new Error('ENOENT')
    },
  })
  const m1 = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'init' }] }
  await collect(adapter.stream(opts('s1', [m1])))

  // Pure blank text with NO image must still be dropped!
  const blank = { id: 'm-blank', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: ' \u200b\ufeff ' }] }
  await collect(adapter.stream(opts('s1', [m1, blank])))
  assert.equal(driver.prompts.length, 1, 'blank text without image must still be dropped')

  // Mixed message: text + good attachment + oversized attachment + broken attachment + offloaded image
  const m2 = {
    id: 'm2',
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: '请看这个报错' },
      { type: 'image', attachment: { attachmentId: 'sha256:good0001', mediaType: 'image/png', name: 'good.png' } },
      { type: 'image', attachment: { attachmentId: 'sha256:huge0002', mediaType: 'image/png', name: 'huge.png' } },
      { type: 'image', attachment: { attachmentId: 'sha256:miss0003', mediaType: 'image/png', name: 'miss.png' } },
      { type: 'image', attachment: { attachmentId: 'sha256:old00004', mediaType: 'image/png', name: 'old.png' }, offloaded: true },
    ],
  }
  await collect(adapter.stream(opts('s1', [m1, blank, m2])))
  assert.equal(driver.prompts.length, 2)
  const blocks = driver.prompts[1].blocks
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[0].text, '请看这个报错')
  assert.deepEqual(blocks[1], { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64, name: 'good.png' })
  assert.equal(blocks[2].type, 'text')
  assert.match(blocks[2].text, /huge\.png.*exceeds/)
  assert.match(blocks[2].text, /miss\.png.*could not be read/)
  assert.match(blocks[2].text, /old\.png.*omitted/)
})

test('queued ACP prompts preserve image blocks across live.queue and drain()', async (t) => {
  let releaseFirst
  const firstPending = new Promise(resolve => { releaseFirst = resolve })
  const driver = makeRecordingEngine('acp', {
    async onPrompt(session, blocks) {
      if (driver.prompts.length === 1) {
        await firstPending
        session.push({ type: 'text', text: 'first done' })
        session.push({ type: 'done', reason: 'stop' })
        return
      }
      session.push({ type: 'text', text: `second saw ${blocks.filter(b => b.type === 'image').length} image` })
      session.push({ type: 'done', reason: 'stop' })
    },
  })
  const { adapter, opts } = makeAdapter(t, { kind: 'acp', engine: driver })
  const m1 = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'start work' }] }
  const firstRun = collect(adapter.stream(opts('s1', [m1])))
  // Wait until Turn 1 is actively running.
  while (driver.prompts.length < 1) await new Promise(r => setTimeout(r, 5))

  // Queue a pure-image + caption prompt while Turn 1 is still running.
  const live = adapter.live.get('s1')
  assert.equal(live.state, 'running')
  adapter.sendInput(live, [
    { type: 'text', text: 'queued screenshot' },
    { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
  ], undefined, 'high', true)
  assert.equal(live.queue.length, 1)
  assert.equal(live.queue[0].text, 'queued screenshot')
  assert.equal(live.queue[0].blocks.length, 2)

  releaseFirst()
  const out = await firstRun
  assert.equal(out.finish.kind, 'stop')
  assert.equal(driver.prompts.length, 2)
  assert.deepEqual(driver.prompts[1].blocks, [
    { type: 'text', text: 'queued screenshot' },
    { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
  ])
  assert.match(out.text, /second saw 1 image/)
})

// =============================================================================
// 3. Direct wire protocol verification for AcpEngine, CodexEngine, ClaudeEngine
// =============================================================================

test('AcpEngine.prompt, CodexEngine.prompt/steer, and ClaudeEngine.prompt/steer emit exact protocol image blocks', async () => {
  // ACP wire payload
  const acpSent = []
  const acp = new AcpEngine('local-agy-cli', { name: 'AGY', kind: 'acp', command: 'agy' }, { findExecutable: p => p })
  acp.caps = { mcpHttp: true, promptImage: true }
  acp.peer = {
    request: async (method, params) => { acpSent.push({ method, params }); return { stopReason: 'end_turn' } },
  }
  const acpSession = acp.sessionFor('s1')
  acpSession.acpSessionId = 'agy-1'
  await acp.prompt(acpSession, [
    { type: 'text', text: 'look' },
    { type: 'image', url: `data:image/png;base64,${TINY_PNG_B64}` },
  ], {})
  assert.deepEqual(acpSent[0], {
    method: 'session/prompt',
    params: {
      sessionId: 'agy-1',
      prompt: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
      ],
    },
  })

  // Codex wire payload (prompt + steer)
  const codexSent = []
  const codex = new CodexEngine('local-codex-cli', { name: 'Codex', kind: 'codex', command: 'codex' }, { findExecutable: p => p })
  codex.peer = {
    request: async (method, params) => { codexSent.push({ method, params }); return { turn: { id: 't-1' } } },
  }
  const thread = codex.threadFor('s1')
  thread.threadId = 'thr-1'
  await codex.prompt(thread, [
    { type: 'text', text: 'debug this' },
    { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
  ], {})
  await codex.steer(thread, [{ type: 'image', mimeType: 'image/jpeg', data: TINY_JPEG_B64 }])
  assert.deepEqual(codexSent[0], {
    method: 'turn/start',
    params: {
      threadId: 'thr-1',
      input: [
        { type: 'text', text: 'debug this' },
        { type: 'image', url: `data:image/png;base64,${TINY_PNG_B64}` },
      ],
    },
  })
  assert.deepEqual(codexSent[1], {
    method: 'turn/steer',
    params: {
      threadId: 'thr-1',
      expectedTurnId: 't-1',
      input: [{ type: 'image', url: `data:image/jpeg;base64,${TINY_JPEG_B64}` }],
    },
  })

  // Claude real ClaudeSession wire payload (prompt + steer)
  const claudeLines = []
  const claude = new ClaudeEngine('local-claude-code', {
    name: 'Claude',
    kind: 'claude',
    command: process.execPath,
    args: ['-e', 'process.stdin.on("data", () => {})'],
  }, { findExecutable: p => p })
  const claudeSession = await claude.open('s1', { cwd: tmpdir() })
  claudeSession.write = (message) => { claudeLines.push(message) }
  await claude.prompt(claudeSession, [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 }])
  await claude.steer(claudeSession, [{ type: 'text', text: 'extra' }, { type: 'image', mimeType: 'image/jpeg', data: TINY_JPEG_B64 }])
  await claude.close()
  assert.deepEqual(claudeLines[0], {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } }],
    },
  })
  assert.deepEqual(claudeLines[1], {
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 'extra' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: TINY_JPEG_B64 } },
      ],
    },
  })
})

// =============================================================================
// 4. read_own_chat (parts.js historyEntry) preserves image placeholders
// =============================================================================

test('parts.js historyEntry preserves image placeholders for pure-image and mixed user messages', () => {
  const pureImg = historyEntry({
    type: 'user/message',
    data: {
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', name: 'error.png' } }],
    },
  }, false)
  assert.equal(pureImg.who, 'user')
  assert.equal(pureImg.text, '[Image: error.png]')

  const mixed = historyEntry({
    type: 'user/message',
    data: {
      source: { kind: 'user' },
      content: [
        { type: 'text', text: '看下这个报错' },
        { type: 'image', attachment: { attachmentId: 'sha256:def', mediaType: 'image/jpeg' } },
      ],
    },
  }, false)
  assert.equal(mixed.text, '看下这个报错\n[Image]')
})
