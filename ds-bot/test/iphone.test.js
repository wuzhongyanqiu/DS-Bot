import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startReview } from '../scripts/iphone.mjs'

test('the iPhone review service binds loopback and serves only its own bundle, never the desktop API', async t => {
  const server = await startReview()
  t.after(() => server.close())
  const base = new URL(server.url.replace(/^ws:/, 'http:'))
  assert.equal(base.hostname, '127.0.0.1')
  const get = path => fetch(new URL(path, base), { signal: AbortSignal.timeout(5000) })
  const page = await get('/web/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  assert.match(await page.text(), /viewport-fit=cover/)
  for (const file of ['style.css', 'app.js']) {
    const response = await get('/web/' + file)
    assert.equal(response.status, 200)
    assert.ok((await response.text()).length > 1000)
  }
  for (const file of ['/api/bot', '/api/bot/feed', '/web/phone.json', '/web/package.json']) {
    const response = await get(file)
    assert.equal(response.status, 404)
  }
})
