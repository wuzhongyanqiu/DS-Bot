import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: "export { QueueDock } from './src/client/queue-dock.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useState: initial => [initial, () => {}],
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  document: dom.window.document,
  window: { matchMedia: () => ({ matches: false }) },
  require: name => (name === 'react' ? react : {}),
})
const { QueueDock } = module.exports

const row = (id, kind, text) => ({ id, source: { kind }, content: [{ type: 'text', text }] })

const dock = (nextTurn, { running = false, pendingSubmissions = [] } = {}) => QueueDock({
  useSession: selector => selector({ running, pendingSubmissions, subagent: null }),
  useProjection: () => ({ 'next-turn': nextTurn }),
  updateQueue: async () => ({ ok: true }),
  loadImage: async () => 'about:blank',
  actions: { reportError: () => {} },
})

// The stub tree holds element objects, function components unevaluated; walk it
// for one class or text leaf.
function collect(node, found = { rows: [], texts: [] }) {
  if (node === null || node === undefined || typeof node === 'boolean') return found
  if (typeof node === 'string' || typeof node === 'number') { found.texts.push(String(node)); return found }
  if (Array.isArray(node)) { for (const item of node) collect(item, found); return found }
  if (typeof node !== 'object') return found
  if (typeof node.type === 'function') { collect(node.type(node.props), found); return found }
  if (typeof node.props?.className === 'string' && node.props.className.split(' ').includes('bt-queue-row')) found.rows.push(node)
  collect(node.props?.children, found)
  return found
}

test('team deliveries in the queue never draw as the user’s own rows (#663)', () => {
  const tree = dock([
    row('u1', 'user', 'ship it when you can'),
    row('b1', 'bot', '[Reply from Writer]\ndone'),
    row('b2', 'bot', '[Group post from Tester]\nlooks fine'),
  ])
  const { rows, texts } = collect(tree)
  assert.equal(rows.length, 1)
  assert.ok(texts.includes('ship it when you can'))
  assert.ok(!texts.some(text => text.includes('[Reply from') || text.includes('[Group post from')))
})

test('a queue of only Bot mail renders nothing', () => {
  const tree = dock([row('b1', 'bot', '[Reply from Writer]\ndone')])
  assert.equal(tree, null)
})

test('the count names only the user’s queued sends', () => {
  const tree = dock([
    row('u1', 'user', 'first'),
    row('u2', 'schedule', 'second, scheduled'),
    row('b1', 'bot', '[Message from Writer]\nnew task'),
  ])
  const { texts } = collect(tree)
  assert.ok(texts.includes('2 queued messages'))
})

test('a user send still in flight shows as sending', () => {
  const tree = dock([], { pendingSubmissions: [{ requestId: 'r1', placement: 'queued', text: 'on its way', attachments: [] }] })
  const { rows, texts } = collect(tree)
  assert.equal(rows.length, 1)
  assert.ok(texts.includes('Sending…'))
})

// Re-render the same dock against a changing inbox, including an empty one.
// Retain hook state so the real edit and send callbacks exercise both races.
test('a claimed row retains the draft until an explicit follow-up or discard', async t => {
  const states = []
  let index
  t.mock.method(react, 'useState', initial => {
    const i = index++
    if (!(i in states)) states[i] = initial
    return [states[i], update => { states[i] = typeof update === 'function' ? update(states[i]) : update }]
  })
  const sends = []
  const errors = []
  let fail = true
  const render = (rows, queueSessionId = 'one') => {
    index = 0
    const tree = QueueDock({
      queueSessionId, useSession: selector => selector({ running: true, pendingSubmissions: [] }),
      useProjection: () => ({ 'next-turn': rows }),
      updateQueue: async () => ({ ok: false, error: { code: 'session/queue-item-not-found' } }),
      actions: {
        reportError: error => errors.push(error),
        send: async (...args) => { if (fail) throw new Error('offline'); sends.push(args) },
      },
    })
    const buttons = {}
    let input
    const visit = node => {
      if (Array.isArray(node)) return node.forEach(visit)
      if (!node?.props) return
      if (typeof node.type === 'function') return visit(node.type(node.props))
      if (node.type === 'button') buttons[node.props['aria-label'] ?? node.props.children[0]] = node.props
      if (node.type === 'textarea') input = node.props
      visit(node.props.children)
    }
    visit(tree)
    return { buttons, input }
  }
  const rows = [row('u1', 'user', 'original')]
  const edit = () => {
    render(rows).buttons['Edit queued message'].onClick()
    render(rows).input.onChange({ target: { value: 'revised' } })
  }
  edit()
  assert.equal(render([]).input.value, 'revised')
  assert.equal(render([], 'two').input, undefined)
  assert.equal(sends.length, 0)
  render([]).buttons['Discard draft'].onClick()
  assert.equal(render([]).input, undefined)
  edit()
  await render(rows).buttons['Save queued message'].onClick()
  assert.equal(render(rows).input.value, 'revised')
  assert.equal(errors.length, 1)
  await render([]).buttons['Send as follow-up'].onClick()
  assert.equal(errors.length, 2)
  assert.equal(render([]).input.value, 'revised')
  fail = false
  await render([]).buttons['Send as follow-up'].onClick()
  assert.deepEqual(sends, [['one', 'revised']])
  assert.equal(render([]).input, undefined)
})
