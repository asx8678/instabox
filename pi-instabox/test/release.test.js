import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { checksumList, releaseDigest, releaseFiles, releaseInstall } from '../release.js'
import { digest } from '../storage.js'
import { plan, scripts } from '../recipes.js'
import { supervise } from '../remote/guard.mjs'

test('hashed application is self-contained, the unprivileged runtime excludes the control plane and uploads cannot supply code', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'piib-release-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const files = releaseFiles(), sums = checksumList(files), install = releaseInstall()
  assert.equal(digest(sums), releaseDigest())
  assert.deepEqual(files.map(([name]) => name).filter(f => f.startsWith('runtime/')).sort(),
    ['runtime/coding-contract.mjs', 'runtime/coding.mjs', 'runtime/loopback.mjs', 'runtime/node-tests.mjs', 'runtime/pause.mjs',
      'runtime/project.mjs', 'runtime/python-tests.mjs', 'runtime/retry.mjs', 'runtime/runner.mjs', 'runtime/test-runner.mjs'])
  assert.ok(install.includes('runtime/fabric/node_modules/pi-fabric/dist/extension-bootstrap.js'))
  assert.ok(install.includes(Buffer.from(sums).toString('base64')))
  for (const [name, bytes] of files) {
    assert.ok(install.includes(bytes.toString('base64')))
    const file = join(scratch, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }
  for (const file of ['protocol.js', 'remote/managed.mjs', 'remote/guard.mjs', 'remote/containment.mjs', 'remote/project-tests.mjs'])
    await import(pathToFileURL(join(scratch, 'app', file)))
  const run = spawnSync(process.execPath, [join(scratch, 'app/remote/entry.mjs'), 'check'], { env: {}, encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.equal(run.stderr, 'Managed worker request failed.\n')
  assert.ok(scripts(plan('', 'fabric').recipe).install.includes(install))
  assert.doesNotMatch(scripts(plan('', 'pi').recipe).install, /sudo|pi-instabox\/app/)
})

test('independent guard does not accept controller exit as an empty systemd scope', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'piib-drain-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const entry = join(cwd, 'child.mjs')
  writeFileSync(entry, `process.on('message', () => process.exit(0))`)
  for (const [i, stopWorkload] of [async () => false, async () => { throw Error('lost') }, async () => true].entries()) {
    const report = await supervise({ cwd, entry, deadline: Date.now() + 3000, reportPath: join(cwd, `guard-${i}`), stopWorkload })
    assert.equal(report.state, i === 2 ? 'exited' : 'stop-unconfirmed')
  }
})
