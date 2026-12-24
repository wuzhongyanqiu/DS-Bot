import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { beginDiff, collectFiles, finishDiff, readDelivery } from '../src/host/im/review-files.js'

const rt = { inData: name => name.endsWith('denied.txt'), redactSecrets: text => text.replaceAll('sensitive', '***') }
function directory(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-review-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('review ignores hidden, hardlinked, symbolic, data and remote targets, and refuses substitutions', async t => {
  const root = directory(t)
  for (const name of ['.hidden.txt', 'denied.txt', 'original.txt', 'visible.txt', 'credentials.txt']) writeFileSync(join(root, name), 'sample')
  linkSync(join(root, 'original.txt'), join(root, 'hard.txt'))
  if (process.platform !== 'win32') symlinkSync(join(root, 'visible.txt'), join(root, 'soft.txt'))
  mkdirSync(join(root, 'project', '.git'), { recursive: true })
  writeFileSync(join(root, 'project', 'other.txt'), 'nested')
  const task = { root, files: [], total: 0 }
  const result = await collectFiles(rt, task, ['.hidden.txt', 'denied.txt', 'credentials.txt', 'hard.txt', 'soft.txt', 'project/other.txt', 'https://invalid.test/file.txt', 'visible.txt'].map(x => '[a](' + x + ')').join(' '))
  assert.equal(result.added, 1)
  assert.equal(task.files[0].name, 'visible.txt')
  writeFileSync(join(root, 'visible.txt'), 'switched')
  await assert.rejects(readDelivery(rt, task, 0))
  await assert.rejects(readDelivery(rt, task, '../'))
})

test('review diff excludes pre-existing edits, untracked files and hidden paths, redacts known secrets', async t => {
  const root = directory(t)
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  for (const file of ['own.js', 'prior.js', '.hidden.js']) writeFileSync(join(root, file), 'initial\n')
  git('add', '--', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base')
  writeFileSync(join(root, 'prior.js'), 'user edit')
  writeFileSync(join(root, 'later.js'), 'untracked')
  const baseline = await beginDiff(root)
  writeFileSync(join(root, 'own.js'), 'sensitive\n')
  writeFileSync(join(root, '.hidden.js'), 'other')
  git('add', 'later.js')
  const result = await finishDiff(rt, { root, baseline })
  assert.deepEqual(result.paths, ['own.js'])
  assert.equal(result.skipped, 3)
  assert.doesNotMatch(result.patch, /sensitive|user edit|untracked|other/)
  assert.match(result.patch, /\+\*\*\*/)
})
