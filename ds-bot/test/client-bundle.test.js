import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { bundleClient } from '../scripts/build-client.mjs'

const committed = () => readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const noop = () => {}
const platform = {
  react: { Component: class {}, createElement: () => null, Fragment: Symbol('Fragment'), useState: initial => [initial, noop], useEffect: noop, useMemo: make => make(), useCallback: fn => fn, useRef: current => ({ current }), useId: () => 'id', useSyncExternalStore: (sub, get) => get(), createContext: initial => ({ value: initial, Provider: noop }), useContext: ctx => ctx.value },
  'react-dom': { createPortal: node => node },
  '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: noop },
}

test('client.js is the build of src/client', async () => {
  assert.equal(await bundleClient(), committed(), 'client.js is stale: run `npm run build` and commit it')
})

// dsh runs client.js as a classic script that hands a factory to the module loader; the
// factory's `require` answers only the shell's platform modules.
test('client.js registers a factory that exports apply and inject', () => {
  const registrations = []
  runInNewContext(committed(), { window: { __ModuleLoader__: { load: registration => registrations.push(registration) } } })
  assert.equal(registrations.length, 1)
  const [{ id, factory, ...rest }] = registrations
  assert.equal(id, 'ds-bot')
  assert.deepEqual(Object.keys(rest), [])

  const requested = []
  const exports = factory((specifier) => {
    requested.push(specifier)
    if (!(specifier in platform)) throw new Error(`no platform module ${specifier}`)
    return platform[specifier]
  })
  assert.deepEqual([...new Set(requested)].sort(), Object.keys(platform).sort())
  assert.equal(Object.prototype.toString.call(exports), '[object Module]')
  assert.deepEqual(Object.keys(exports), ['apply', 'inject'])
  assert.equal(typeof exports.apply, 'function')
  // No `configForms`: the client never writes the user's DSH settings, such as the
  // work-details mode it once held at `verbose`.
  assert.deepEqual(Array.from(exports.inject), ['sessions', 'uiWorkspace', 'uiConversation', 'slots', 'theme', 'layout'])
})

test('a failed late overlay registration is recovered while the sidebar is already mounted', () => {
  const effects = new Map()
  const entries = new Map()
  const timers = new Map()
  let nextTimer = 0
  let declaration = false
  let lateRegistrations = []
  const slots = {
    entries: slot => [...(entries.get(slot) ?? [])],
    spec: slot => (slot === 'shell.overlay' && !declaration ? undefined : {}),
    subscribe: () => noop,
    inject(slot, callback) {
      if (slots.spec(slot) !== undefined) return callback()
      const pending = { callback }
      lateRegistrations.push(pending)
      return () => pending.dispose?.()
    },
    register(options, component) {
      const rows = entries.get(options.name) ?? new Set()
      entries.set(options.name, rows)
      const row = { options, component }
      rows.add(row)
      return () => rows.delete(row)
    },
  }
  let apply
  const window = {
    innerWidth: 1440, addEventListener: noop, removeEventListener: noop,
    __ModuleLoader__: { load: ({ factory }) => { apply = factory(key => platform[key]).apply } },
  }
  const document = {
    body: { dataset: {}, style: { setProperty: noop, removeProperty: noop } },
    head: { appendChild: noop }, styleSheets: [], documentElement: { dataset: {}, hasAttribute: () => false },
    querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop,
    createElement: () => ({ dataset: {}, textContent: '', remove: noop }),
  }
  runInNewContext(committed(), {
    window, document, localStorage: { getItem: () => null, setItem: noop, removeItem: noop }, console: { warn: noop },
    setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer }, clearTimeout: id => timers.delete(id),
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop, MutationObserver: class { observe() {} disconnect() {} },
  })
  apply({
    effect: (setup, label) => effects.set(label, setup), slots, get: noop, inject: () => ({ dispose: noop }),
    sessions: { list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => noop } },
    theme: { overrideTokens: () => noop }, layout: {}, uiWorkspace: {},
  })
  const stop = effects.get('ds-bot: surface')()
  const hasOverlay = () => slots.entries('shell.overlay').some(row => row.options.id === 'bot')
  assert.ok(slots.entries('sidebar.workspaces').some(row => row.component.name === 'TeamSidebar'))
  assert.equal(hasOverlay(), false)

  // A deferred setup error retires that injection in DSH. Other overlays land.
  declaration = true
  const register = slots.register
  slots.register = (options, component) => {
    if (options.id === 'bot') throw new Error('late registration failed')
    return register(options, component)
  }
  for (const pending of lateRegistrations) {
    try { pending.dispose = pending.callback() } catch { /* The host retires this callback. */ }
  }
  lateRegistrations = []
  slots.register = register
  assert.equal(hasOverlay(), false)
  assert.ok(slots.entries('shell.overlay').some(row => row.options.id === 'bot-toast'))

  const callbacks = [...timers.values()]
  timers.clear()
  for (const callback of callbacks) callback()
  assert.equal(hasOverlay(), true)
  stop()
  assert.equal(hasOverlay(), false)
})
