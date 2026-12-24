import { build } from 'esbuild'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRelayServer } from '../../link/server/server.ts'

const source = fileURLToPath(new URL('../../link/review/', import.meta.url))

export async function startReview(port = 0) {
  const webDir = await mkdtemp(join(tmpdir(), 'ds-bot-review-'))
  const clean = () => rm(webDir, { recursive: true, force: true })
  try {
    await build({ entryPoints: [join(source, 'app.js')], bundle: true, platform: 'browser', target: 'safari16', outfile: join(webDir, 'app.js') })
    for (const name of ['index.html', 'style.css']) await copyFile(join(source, name), join(webDir, name))
    const server = await startRelayServer({ host: '127.0.0.1', port, webDir })
    return { url: server.url, close: () => server.close().finally(clean) }
  } catch (error) {
    await clean()
    throw error
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2] ?? 8787)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Expected a port between 1024 and 65535')
  const server = await startReview(port)
  console.log('DS Bot review • http://127.0.0.1:' + port + '/web/ • Ctrl+C to stop')
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void server.close() })
}
