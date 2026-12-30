import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { projectInput, projectManifest } from '../coding-project.js'
import { envelope, stage } from '../protocol.js'
import { autonomousModels } from '../remote/coding-contract.mjs'
import { projectManifest as remoteManifest, projectReplacement, readProject } from '../remote/project.mjs'
import { validTestReceipt } from '../remote/test-receipt.mjs'
import { digest } from '../storage.js'
import { packInput } from '../transfer.js'
import { captureInput, manifestTree } from '../workspace.js'

const row = (path, text, mode = 0o100644) => ({ path, mode, size: Buffer.byteLength(text), sha256: digest(text) })
const manifestDigest = files => digest(JSON.stringify(files))

for (const [side, overlay] of [['host', projectManifest], ['VM', remoteManifest]]) {
  test(`${side} overlay preserves interleaved binary, executable and empty archive rows exactly`, () => {
    const before = row('a.bin', Buffer.from([0, 255])), between = row('c.sh', 'ignored', 0o100755), after = row('z.txt', '')
    const base = Object.freeze([before, row('b.py', 'old'), between, row('d.ts', 'original'), after].map(Object.freeze))
    const files = ['b.py', 'd.ts'], wire = JSON.stringify([{ path: 'b.py', text: '# π' }, { path: 'd.ts', text: '// new' }])
    const b = row('b.py', '# π'), d = row('d.ts', '// new')
    assert.deepEqual(overlay(wire, files), [b, d])
    assert.equal(JSON.stringify(overlay(wire, files, base)), JSON.stringify([before, b, between, d, after]))
    assert.throws(() => overlay(wire, files, base.filter(r => r.path !== 'd.ts')))
    assert.throws(() => overlay(wire, files, base.map(r => r.path === 'b.py' ? { ...r, mode: 0o100755 } : r)))
  })
}

test('stage a full Git archive with a large autonomous focus and bind mixed test receipts to the full edit', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'piib-large-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo'), retained = join(root, 'retained'), uploads = join(root, 'uploads')
  for (const dir of [repo, uploads, join(repo, 'src'), join(repo, 'other')]) mkdirSync(dir)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@invalid', ...args], {
    cwd: repo, env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  git('init', '-q', '--template=')
  const tests = ['src/check.test.mjs', 'src/check.test.ts', 'src/test_check.py']
  const selected = ['README.md', ...tests, ...Array.from({ length: 14 }, (_, i) => `src/unit${i}.ts`)].sort()
  for (const path of selected) writeFileSync(join(repo, path), path === 'README.md' ? 'notes\n'.repeat(6500) :
    path.endsWith('.py') ? '# fixture\n' : `// ${path}\n`)
  for (let i = 0; i < 130; i++) writeFileSync(join(repo, `other/file${i}.ts`), '// outside marker\n')
  writeFileSync(join(repo, 'other/ignored.test.ts'), '// not selected\n', { mode: 0o755 })
  git('add', '.')
  git('commit', '-qm', 'base')
  const captured = await captureInput(repo, retained), preview = { input: captured, retained }
  assert.equal(captured.files.length, 131 + selected.length)
  const options = { test: true, autonomous: true }
  assert.throws(() => projectInput(preview, autonomousModels, options), /focus/)
  const coding = projectInput(preview, autonomousModels, { ...options, focus: ['src/', 'README.md'] })
  assert.deepEqual(coding.files, selected)
  assert.deepEqual(coding.tests, tests)
  const wire = readProject(retained, selected)
  assert.ok(selected.length > 12 && Buffer.byteLength(wire) > 32 * 1024)
  assert.ok(!wire.includes('outside marker'))
  assert.equal(coding.source, digest(wire))
  const archive = await packInput(retained, captured, join(uploads, 'input.bin'))
  const releaseDigest = digest('release')
  const params = { jobId: randomUUID(), task: 'Update unit zero.', machineId: 'm_large', tag: 'abcdef0123456789',
    profileDigest: digest('profile'), imageDigest: digest('image'), deadline: Date.now() + 600_000,
    inputDigest: captured.digest, releaseDigest, archive, coding }
  const { input, binding } = envelope(params)
  const upload = (dir, body, key, source = uploads) => {
    writeFileSync(join(source, 'input.json'), JSON.stringify(body))
    return stage(dir, source, body.jobId, key, releaseDigest)
  }
  const dir = join(root, 'accepted'), staged = join(dir, 'work/repo')
  assert.deepEqual(await upload(dir, input, binding), { staged: binding.envelopeDigest })
  assert.deepEqual((await manifestTree(staged)).files, captured.files)
  assert.equal(readProject(staged, coding.files), wire)

  // Independent full-tree oracle: only write the approved text, never run the fixtures.
  const edit = { path: 'src/unit0.ts', text: '// changed α\n' }
  const candidate = projectReplacement(coding, wire, JSON.stringify([edit]))
  writeFileSync(join(staged, edit.path), edit.text)
  const actual = await manifestTree(staged)
  assert.deepEqual(actual.files, captured.files.map(r => r.path === edit.path ? row(edit.path, edit.text) : r))
  assert.deepEqual(projectManifest(candidate, selected, captured.files), actual.files)
  assert.deepEqual(remoteManifest(candidate, selected, captured.files), actual.files)
  const receipt = { version: 1, runner: 'node-python', jobId: input.jobId, epoch: input.epoch,
    envelopeDigest: binding.envelopeDigest, candidateDigest: actual.digest, files: tests,
    admitted: true, drained: true, passed: true }
  const accepts = patch => validTestReceipt({ ...receipt, ...patch }, input, binding, actual.digest)
  assert.equal(accepts({}), true)
  for (const patch of [{ runner: 'node-test' }, { runner: 'python-unittest' }, { files: tests.slice(0, 2) },
    { candidateDigest: captured.digest }, { candidateDigest: digest(candidate) },
    { candidateDigest: manifestDigest(projectManifest(candidate, selected)) }]) assert.equal(accepts(patch), false)

  // Rebind each negative case so the envelope checksum cannot mask a missing semantic check.
  async function refuse(body, source = uploads) {
    const target = join(root, randomUUID())
    const key = { ...binding, envelopeDigest: digest(JSON.stringify(body)) }
    await assert.rejects(upload(target, body, key, source), /Invalid/)
    assert.equal(existsSync(join(target, 'staged.json')), false)
  }
  await refuse({ ...input, coding: { ...coding, autonomous: false } })
  await refuse({ ...input, coding: { ...coding, files: [...selected, 'other/file0.ts'].sort() } })
  await refuse({ ...input, coding: { ...coding, source: captured.digest } })
  await refuse({ ...input, inputDigest: manifestDigest(projectManifest(wire, selected)) })

  // Same text and focus, but a real repacked executable with matching archive and tree digests.
  const forged = join(root, 'forged')
  mkdirSync(forged)
  chmodSync(join(retained, edit.path), 0o755)
  const executable = await manifestTree(retained)
  const changed = await packInput(retained, executable, join(forged, 'input.bin'))
  await refuse({ ...input, inputDigest: executable.digest, archive: changed }, forged)
})
