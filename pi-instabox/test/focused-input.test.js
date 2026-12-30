import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { projectInput, projectManifest, projectNotice } from '../coding-project.js'
import { autonomousModels } from '../remote/coding-contract.mjs'
import { encodeProject } from '../remote/project.mjs'
import { digest } from '../storage.js'

const models = {
  main: 'openai-codex/gpt-6.3-astra', implementer: 'openai-codex/gpt-6.3-astra', verifier: 'openai-codex/gpt-6.2-sol',
}
const rows = ['README.md', 'src/a.test.cts', 'src/b.test.mjs', 'src/core.py', 'src/test_core.py'].map(path => ({ path, text: '1\n' }))
const files = rows.map(row => row.path)
const wire = encodeProject(rows)
const focus = ['src/', 'README.md']
const record = ({ path, text }) => ({ path, mode: 0o100644, size: Buffer.byteLength(text), sha256: digest(text) })
const archive = files => ({ files, digest: digest(JSON.stringify(files)) })

function fixture(t) {
  const retained = mkdtempSync(join(realpathSync(tmpdir()), 'piib-focus-'))
  t.after(() => rmSync(retained, { recursive: true, force: true }))
  for (const { path, text } of rows) {
    const file = join(retained, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  // Only the selected files exist here: constructing model input must not open
  // the rest of the tree. Actual archive verification is a separate boundary.
  const outside = Array.from({ length: 130 }, (_, i) => ({
    ...record({ path: `src2/${100 + i}.test.ts`, text: 'outside' }), mode: 0o100755,
  }))
  return { retained, input: archive([...rows.map(record), ...outside]) }
}

test('focus binds only canonical selected files and mixed tests, replay preserves the full archive', t => {
  const preview = fixture(t)
  const coding = projectInput(preview, models, { focus, test: true, warm: true })
  assert.deepEqual(coding, { contract: 'project', models, source: digest(wire), files,
    tests: ['src/a.test.cts', 'src/b.test.mjs', 'src/test_core.py'], warm: true })
  const notice = projectNotice(coding)
  assert.match(notice, /full approved workspace/)
  assert.match(notice, /node-python/)
  assert.match(notice, /10m.*2h/)
  assert.doesNotMatch(notice, /src2/)
  const updated = [{ path: 'README.md', text: 'changed π' }, ...rows.slice(1)]
  const candidate = encodeProject(updated)
  assert.deepEqual(projectManifest(candidate, files), updated.map(record))
  const base = preview.input.files
  const result = projectManifest(candidate, files, base)
  assert.deepEqual(result, [...updated.map(record), ...base.slice(files.length)])
  assert.notEqual(archive(result).digest, digest(candidate))
  assert.equal(archive(base).digest, preview.input.digest)
  assert.throws(() => projectInput(preview, models, { focus: ['README.md'], test: true }))
  assert.throws(() => projectInput(preview, models, { focus: ['src/test_core.py'], test: true }))
})

test('reject invalid, partial, overlapping or unmatched focus and stale selected bytes', t => {
  const preview = fixture(t)
  for (const focus of [null, 'src/', [], [null], [''], ['src'], ['src//'], ['src/co'], ['src/*'],
    ['src/', 'missing'], ['src/', 'src/core.py'], ['README.md', 'README.md'], ['../src/'], ['/src/'], ['SRC/']]) {
    assert.throws(() => projectInput(preview, models, { focus }))
  }
  writeFileSync(join(preview.retained, 'README.md'), '2\n')
  assert.throws(() => projectInput(preview, models, { focus }))
  assert.deepEqual(projectInput(preview, models, { focus: ['src/'] }).files, files.slice(1))
})

test('reject stale full digest, unsafe outside records, invalid overlay and filtered candidate bytes', t => {
  const { retained, input } = fixture(t)
  const approve = input => projectInput({ retained, input }, models, { focus })
  assert.throws(() => approve({ ...input, digest: archive(rows.map(record)).digest }))
  const last = input.files.at(-1)
  for (const patch of [{ extra: true }, { path: 'zzz/.env' }, { path: 'src2/100.test.ts' }, { path: 'src2/228.test.ts/x' }, { path: 'src2/228.test.tS' },
    { path: 'src2/ALIAS/../x' }, { path: 'aaa.txt' }, { mode: 0o120000 }, { sha256: 'x' }, { size: -1 }, { size: 33554432 }]) {
    const invalid = archive([...input.files.slice(0, -1), { ...last, ...patch }])
    assert.throws(() => approve(invalid))
    assert.throws(() => projectManifest(wire, files, invalid.files))
  }
  assert.throws(() => projectManifest(wire, files, input.files.slice(1)))
  const filtered = encodeProject([{ path: 'README.md', text: 'version https://git-lfs.github.com/spec/v1\n' }])
  assert.throws(() => projectManifest(filtered, ['README.md'], input.files))
})

test('autonomous authorization is one-shot and connected defaults preserve the six-field form', t => {
  const preview = fixture(t)
  preview.input = archive(rows.map(record))
  const connected = projectInput(preview, models, { focus: undefined, autonomous: false })
  assert.deepEqual(connected, projectInput(preview, models))
  assert.equal(Object.hasOwn(connected, 'autonomous'), false)
  const coding = projectInput(preview, autonomousModels, { focus, autonomous: true })
  assert.deepEqual(coding, { ...connected, models: autonomousModels, autonomous: true })
  assert.match(projectNotice(coding), /billable DeepSeek.*offline/)
  assert.throws(() => projectInput(preview, autonomousModels, { autonomous: true, warm: true }))
  assert.throws(() => projectInput(preview, models, { autonomous: true }))
  assert.throws(() => projectInput(preview, autonomousModels))
})
