import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  decodeProject, encodeProject, projectLimits, projectManifest, projectPaths, projectReplacement, readProject,
  testPaths, testRunner,
} from '../remote/project.mjs'
import { projectInput, projectManifest as hostManifest } from '../coding-project.js'

const models = Object.freeze({
  main: 'openai-codex/gpt-6.3-astra',
  implementer: 'openai-codex/gpt-6.3-astra',
  verifier: 'openai-codex/gpt-6.2-sol',
})
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const byteLength = (value) => Buffer.byteLength(value, 'utf8')

function tempDir(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'piib-project-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function sortRows(rows) {
  return [...rows].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
}

function writeRows(root, rows) {
  for (const row of sortRows(rows)) {
    const file = join(root, ...row.path.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, row.text, 'utf8')
  }
}

function manifest(rows) {
  return sortRows(rows).map(({ path, text }) => {
    const data = Buffer.from(text, 'utf8')
    return { path, mode: 0o100644, size: data.length, sha256: sha256(data) }
  })
}

function makePreview(root, rows) {
  writeRows(root, rows)
  const files = manifest(rows)
  return { input: { files, digest: sha256(JSON.stringify(files)) }, retained: root }
}

function inputPreview(retained, files, digestValue) {
  return {
    input: { files, digest: digestValue === undefined ? sha256(JSON.stringify(files)) : digestValue },
    retained,
  }
}

function manifestRow(path, text, overrides) {
  const data = Buffer.from(text, 'utf8')
  const row = { path, mode: 0o100644, size: data.length, sha256: sha256(data) }
  return overrides ? { ...row, ...overrides } : row
}

test('projectPaths accepts sorted valid paths and locks all test files', () => {
  const files = [
    'config/app.json',
    'lib/helper.js',
    'src/app.config.js',
    'src/app.js',
    'src/app.test.js',
    'src/util.test.mjs',
    'test/index.test.cjs',
  ]
  const tests = ['src/app.test.js', 'src/util.test.mjs', 'test/index.test.cjs']
  assert.equal(projectPaths(files, []), true)
  assert.equal(projectPaths(files, tests), true)
  assert.equal(projectPaths(files, tests.slice(0, 2)), false)
  assert.equal(projectPaths(files, [...tests].reverse()), false)
  assert.equal(projectPaths(files, [...tests.slice(0, 2), 'test/other.test.js']), false)
  assert.equal(projectPaths(['src/b.js', 'src/a.js'], []), false)
})

test('projectPaths enforces file, test and editable-file limits', () => {
  assert.deepEqual(projectLimits, { files: 128, fileBytes: 49152, bundleBytes: 131072, tests: 12 })
  const files = Array.from({ length: 128 }, (_, i) => `src/f${i}.js`).sort()
  assert.equal(projectPaths(files, []), true)
  assert.equal(projectPaths([...files, 'src/z.js'], []), false)
  assert.equal(projectPaths([], []), false)
  const tests = Array.from({ length: 12 }, (_, i) => `src/t${i}.test.js`).sort()
  assert.equal(projectPaths(['src/app.js', ...tests], tests), true)
  const over = [...tests, 'src/z.test.js']
  assert.equal(projectPaths(['src/app.js', ...over], over), false)

  const onlyTest = ['src/only.test.js']
  assert.equal(projectPaths(onlyTest, onlyTest), false)
})

test('projectPaths rejects unsafe, colliding and unsupported paths', () => {
  const invalid = [
    ['/src/app.js'],
    ['src/../app.js'],
    ['src/./app.js'],
    ['src//app.js'],
    ['src/-app.js'],
    ['src/.hidden.js'],
    ['node_modules/app.js'],
    ['deps/app.js'],
    ['src/app.exe'],
    ['src/bad name.js'],
    ['src/secrets.json'],
    ['src/App.JS'],
    ['src/long' + 'a'.repeat(80) + '.js'],
    ['src/OK.js', 'src/ok.js'],
    ['src/ok.js', 'src/ok.js'],
  ]
  for (const files of invalid) {
    assert.equal(projectPaths(files, []), false, files.join(','))
  }
})

test('encodeProject and decodeProject sort, validate and roundtrip multi-directory Unicode rows', () => {
  const rows = [
    { path: 'src/app.config.json', text: '{"name":"café","emoji":"🌍"}\n' },
    { path: 'lib/helper.js', text: 'export const greeting = "こんにちは"\n' },
    { path: 'src/app.js', text: 'export const value = 1\n' },
  ]
  const expected = sortRows(rows)
  const wire = encodeProject(rows)
  assert.equal(wire, JSON.stringify(expected))
  const paths = expected.map((row) => row.path)
  assert.deepEqual(decodeProject(wire, paths), expected)
  assert.throws(() => decodeProject(wire, [...paths].reverse()))
  assert.throws(() => decodeProject(wire, [paths[0]]))
  assert.throws(() => decodeProject(JSON.stringify(expected, null, 2), paths))
  assert.throws(() => decodeProject(JSON.stringify([...expected].reverse()), paths))
  assert.throws(() => decodeProject(wire + '\n', paths))
  assert.throws(() => decodeProject('not json', paths))
  assert.throws(() => decodeProject('[{"path":"src/app.js","text":"x","text":"x"}]', ['src/app.js']))
})

test('encodeProject enforces per-file, combined, text and row limits', () => {
  const maxText = '🌍'.repeat(48 * 1024 / 4)
  const maxWire = encodeProject([{ path: 'src/max.js', text: maxText }])
  assert.equal(decodeProject(maxWire, ['src/max.js'])[0].text, maxText)
  assert.throws(() => encodeProject([{ path: 'src/max.js', text: maxText + 'b' }]))

  const combined = ['src/a.js', 'src/b.js', 'src/c.js'].map(path => ({ path, text: maxText }))
  combined[2].text = '"\n'
  combined[2].text += 'x'.repeat(131072 - byteLength(JSON.stringify(combined)))
  const wire = encodeProject(combined)
  assert.equal(byteLength(wire), 131072)
  const files = combined.map(row => row.path)
  assert.deepEqual(decodeProject(wire, files), combined)
  combined[2].text += 'x'
  assert.throws(() => encodeProject(combined))
  assert.throws(() => decodeProject(JSON.stringify(combined), files))
  assert.throws(() => projectReplacement({ files, tests: [] }, wire, JSON.stringify([combined[2]])))

  assert.throws(() => encodeProject([{ path: 'src/a.js', text: '' }]))
  assert.throws(() => encodeProject([{ path: 'src/a.js', text: '   \n\t' }]))
  assert.throws(() => encodeProject([{ path: 'src/a.js', text: 'ok\0bad' }]))
  assert.throws(() => encodeProject([{ path: 'src/a.js', text: '\ud800' }]))
  assert.throws(() => encodeProject([{ path: 'src/a.js', text: 'ok', extra: 1 }]))
  assert.throws(() => encodeProject([{ path: 'src/a.js' }]))
  assert.throws(() => encodeProject([]))
  assert.throws(() => encodeProject([{ path: 'src/a.js', text: 'a' }, { path: 'src/a.js', text: 'b' }]))
  assert.throws(() => encodeProject([{ path: 'src/a.js', text: 'a' }, { path: 'src/a.js', text: 'a' }]))
  assert.throws(() => encodeProject([{ path: '../a.js', text: 'a' }]))
  const tooMany = Array.from({ length: 129 }, (_, i) => ({ path: 'src/f' + i + '.js', text: 'x' }))
  assert.throws(() => encodeProject(tooMany))
})

test('projectReplacement applies subset and full updates while locking tests', () => {
  const originalRows = sortRows([
    { path: 'src/app.js', text: 'export const value = 1\n' },
    { path: 'src/constants.json', text: '{"enabled":true}\n' },
    { path: 'src/app.test.js', text: 'import { value } from "./app.js"\nconsole.log(value)\n' },
    { path: 'lib/helper.js', text: 'export const helper = () => 1\n' },
  ])
  const paths = originalRows.map((row) => row.path)
  const tests = ['src/app.test.js']
  const original = encodeProject(originalRows)
  const coding = { contract: 'project', models, source: sha256(original), files: paths, tests, warm: false }
  const originalText = (path) => originalRows.find((row) => row.path === path).text

  const subset = projectReplacement(coding, original, JSON.stringify([
    { path: 'src/app.js', text: 'export const value = 2\n' },
    { path: 'lib/helper.js', text: 'export const helper = () => 2\n' },
  ]))
  const subsetRows = decodeProject(subset, paths)
  assert.equal(subsetRows.find((row) => row.path === 'src/app.js').text, 'export const value = 2\n')
  assert.equal(subsetRows.find((row) => row.path === 'lib/helper.js').text, 'export const helper = () => 2\n')
  assert.equal(subsetRows.find((row) => row.path === 'src/app.test.js').text, originalText('src/app.test.js'))
  assert.equal(subsetRows.find((row) => row.path === 'src/constants.json').text, originalText('src/constants.json'))

  const fullRows = subsetRows.map((row) => row.path === 'src/constants.json'
    ? { ...row, text: '{"enabled":false}\n' }
    : row)
  const full = projectReplacement(coding, original, JSON.stringify(fullRows))
  assert.equal(full, encodeProject(fullRows))

  const answer = (path, text) => JSON.stringify([{ path, text }])
  assert.throws(() => projectReplacement(coding, original, JSON.stringify(fullRows.map((row) => ({ ...row, text: originalText(row.path) })))))
  assert.throws(() => projectReplacement(coding, original, answer('src/app.js', originalText('src/app.js'))))
  assert.throws(() => projectReplacement(coding, original, answer('src/missing.js', 'x')))
  assert.throws(() => projectReplacement(coding, original, '[{"path":"lib/helper.js","text":"a"},{"path":"lib/helper.js","text":"b"}]'))
  assert.throws(() => projectReplacement(coding, original, '[{"path":"lib/helper.js","path":"lib/helper.js","text":"changed"}]'))
  assert.throws(() => projectReplacement(coding, original, answer('src/app.test.js', 'changed')))
  assert.throws(() => projectReplacement(coding, original, answer('src/app.test.js', originalText('src/app.test.js'))))
  assert.throws(() => projectReplacement(coding, original, 'not json'))
  assert.throws(() => projectReplacement(coding, original, '[]'))
  assert.throws(() => projectReplacement(coding, original, '[{}]'))
  assert.throws(() => projectReplacement(coding, original, '[{"path":"lib/helper.js","text":null}]'))
  assert.throws(() => projectReplacement(coding, original, answer('lib/helper.js', '')))
  assert.throws(() => projectReplacement(coding, original, answer('lib/helper.js', '   ')))
  assert.throws(() => projectReplacement(coding, original, answer('lib/helper.js', 'a\0b')))
  assert.throws(() => projectReplacement(coding, original, answer('lib/helper.js', 'a'.repeat(48 * 1024 + 1))))
  assert.throws(() => projectReplacement(coding, original, answer('lib/helper.js', '\ud800')))
  assert.throws(() => projectReplacement(coding, original, answer('../escape.js', 'x')))
})

test('readProject reads a real multi-directory Unicode tree into canonical wire', (t) => {
  const root = tempDir(t)
  const rows = sortRows([
    { path: 'lib/helper.js', text: 'export const pi = 3.14\n' },
    { path: 'src/app.config.json', text: '{"title":"こんにちは 🌍"}\n' },
    { path: 'src/app.js', text: 'const café = "naïve"\n' },
  ])
  writeRows(root, rows)
  const paths = rows.map((row) => row.path)
  const wire = readProject(root, paths)
  assert.equal(wire, encodeProject(rows))
  assert.match(wire, /こんにちは/)
})

test('readProject rejects links, unsafe modes, empty, invalid UTF-8 and oversize files', (t) => {
  const root = tempDir(t)
  writeRows(root, [{ path: 'src/real.js', text: 'export const real = 1\n' }])
  symlinkSync(join(root, 'src', 'real.js'), join(root, 'src', 'link.js'))
  assert.throws(() => readProject(root, ['src/link.js']))

  mkdirSync(join(root, 'actual'), { recursive: true })
  writeFileSync(join(root, 'actual', 'helper.js'), 'export const helper = 1\n')
  symlinkSync(join(root, 'actual'), join(root, 'lib'), 'dir')
  assert.throws(() => readProject(root, ['lib/helper.js']))

  writeRows(root, [{ path: 'src/orig.js', text: 'export const orig = 1\n' }])
  linkSync(join(root, 'src', 'orig.js'), join(root, 'src', 'hard.js'))
  assert.throws(() => readProject(root, ['src/hard.js']))

  writeRows(root, [{ path: 'src/exec.js', text: 'export const exec = 1\n' }])
  chmodSync(join(root, 'src', 'exec.js'), 0o755)
  assert.throws(() => readProject(root, ['src/exec.js']))

  writeFileSync(join(root, 'src', 'zero.js'), '')
  assert.throws(() => readProject(root, ['src/zero.js']))
  writeRows(root, [{ path: 'src/blank.js', text: '   \n\t' }])
  assert.throws(() => readProject(root, ['src/blank.js']))
  writeFileSync(join(root, 'src', 'nul.js'), Buffer.from('const a = 1\0\n', 'utf8'))
  assert.throws(() => readProject(root, ['src/nul.js']))
  writeFileSync(join(root, 'src', 'badutf.js'), Buffer.from([0xc3, 0x28]))
  assert.throws(() => readProject(root, ['src/badutf.js']))
  writeFileSync(join(root, 'src', 'big.js'), 'a'.repeat(48 * 1024 + 1))
  assert.throws(() => readProject(root, ['src/big.js']))
  assert.throws(() => readProject(root, ['src/missing.js']))

  symlinkSync(root, join(root, 'root-link'), 'dir')
  assert.throws(() => readProject(join(root, 'root-link'), ['src/real.js']))
  assert.throws(() => readProject(root, ['src/real.js', 'src/real.js']))
  assert.throws(() => readProject(root, ['src/real.js', 'src/orig.js']))
})

test('mixed test paths are sorted, classified and locked, including TypeScript and Python', (t) => {
  const node = ['a.test.cjs', 'b.test.cts', 'c.test.js', 'd.test.mjs', 'e.test.mts', 'f.test.ts']
  const python = ['pkg/math_test.py', 'pkg/test_math.py']
  const tests = [...node, ...python]
  const files = [...tests, 'pkg/__init__.py', 'package.json', 'test_pkg/math.py', 'test.ts'].sort()
  assert.deepEqual(testPaths([...files].reverse()), tests)
  assert.equal(testRunner(tests), 'node-python')
  assert.equal(testRunner(node), 'node-test')
  assert.equal(testRunner(python), 'python-unittest')
  assert.throws(() => testRunner(['test.ts']))
  assert.throws(() => testRunner([python[0], python[0]]))
  assert.equal(projectPaths(files, tests), true)
  assert.equal(projectPaths(files, node), false)
  assert.equal(projectPaths(['pkg/.test.py'], []), false)
  assert.equal(projectPaths(['pkg/__init__.py.json'], []), false)
  const rows = files.map(path => ({ path, text: path === 'pkg/__init__.py' ? '' : '{}' }))
  const root = tempDir(t)
  writeRows(root, rows)
  const wire = readProject(root, files)
  assert.equal(wire, encodeProject(rows))
  for (const path of tests) {
    assert.throws(() => projectReplacement({ files, tests }, wire, JSON.stringify([{ path, text: 'changed' }])))
  }
})

test('projectManifest overlays only exact selected paths and preserves unrelated modes and Unicode', () => {
  const changed = [{ path: 'src/a.ts', text: '🌏 café\n' }]
  const wire = encodeProject(changed), files = ['src/a.ts']
  const old = manifestRow(files[0], 'old')
  const script = manifestRow('bin/run', 'run', { mode: 0o100755 })
  const asset = manifestRow('資料/é.bin', 'x'.repeat(50000))
  const base = Object.freeze([script, old, asset].map(row => Object.freeze(row)))
  const selected = manifest(changed)
  assert.deepEqual(projectManifest(wire, files), selected)
  const result = projectManifest(wire, files, base)
  assert.deepEqual(result, [script, ...selected, asset])
  assert.deepEqual(hostManifest(wire, files, base), result)
  assert.equal(base[1].sha256, sha256('old'))
  const invalid = [null, [], [script], [old, script], [old, old], [script, script, old],
    [old, { ...old, path: 'src/a.ts/sub' }], [{ ...old, path: 'Src/b.ts' }, old],
    [{ ...script, path: '../bin' }, old], [{ ...script, path: '.env' }, old],
    [{ ...script, mode: 0o120000 }, old], [{ ...old, mode: 0o100755 }],
    [{ ...old, sha256: 'bad' }], [{ ...old, extra: true }], [{ ...old, size: -1 }],
    [{ ...script, size: 33554432 - old.size }, old]]
  for (const rows of invalid) assert.throws(() => projectManifest(wire, files, rows))
})

test('projectInput hashes only the requested directory and file within a larger archive', (t) => {
  const focused = [
    { path: 'README.md', text: '概要\n' },
    { path: 'src/app.test.ts', text: 'export {}\n' },
    { path: 'src/app.ts', text: 'export const answer = 42\n' },
    { path: 'src/pkg/test_app.py', text: 'assert True\n' },
  ]
  const outside = Array.from({ length: 130 }, (_, i) => ({ path: `src-other/${i}.test.js`, text: 'outside' }))
  const preview = makePreview(tempDir(t), [...focused, ...outside])
  const coding = projectInput(preview, models, { test: true, focus: ['src/', 'README.md'] })
  const wire = encodeProject(focused)
  assert.deepEqual(coding.files, focused.map(row => row.path))
  assert.deepEqual(coding.tests, ['src/app.test.ts', 'src/pkg/test_app.py'])
  assert.equal(coding.source, sha256(wire))
  assert.deepEqual(projectManifest(wire, coding.files, preview.input.files), preview.input.files)
  assert.throws(() => projectReplacement(coding, wire, encodeProject([outside[0]])))
  assert.throws(() => projectInput(preview, models))
  for (const focus of [[], ['src'], ['../src/'], ['/src/'], ['src/', 'missing.js']]) {
    assert.throws(() => projectInput(preview, models, { focus }))
  }
})

test('projectInput builds exact project coding for valid retained trees', (t) => {
  const root = tempDir(t)
  const rows = sortRows([
    { path: 'lib/helper.js', text: 'export const greet = "こんにちは"\n' },
    { path: 'src/app.js', text: 'import { greet } from "../lib/helper.js"\nexport const run = () => greet\n' },
    { path: 'src/app.test.js', text: 'import { run } from "./app.js"\nconsole.log(run())\n' },
    { path: 'src/util.test.mjs', text: 'import { greet } from "../lib/helper.js"\nconsole.log(greet)\n' },
  ])
  const preview = makePreview(root, rows)
  const paths = rows.map((row) => row.path)
  const wire = encodeProject(rows)
  const source = sha256(wire)

  const plain = projectInput(preview, models)
  assert.deepEqual(plain, { contract: 'project', models, source, files: paths, tests: [], warm: false })
  assert.deepEqual(Object.keys(plain), ['contract', 'models', 'source', 'files', 'tests', 'warm'])

  const expectedTests = paths.filter((path) => /\.test\.(?:mjs|js|cjs)$/.test(path))
  const tested = projectInput(preview, models, { test: true, warm: true })
  assert.deepEqual(tested, { contract: 'project', models, source, files: paths, tests: expectedTests, warm: true })
  assert.deepEqual(tested.files, [...tested.files].sort())
  assert.equal(new Set(tested.files).size, tested.files.length)
  assert.deepEqual(tested.tests, [...tested.tests].sort())

  assert.deepEqual(projectInput(preview, models, { test: true }).tests, expectedTests)
  assert.equal(projectInput(preview, models, { test: true }).warm, false)
  const warmed = projectInput(preview, models, { warm: true })
  assert.deepEqual(warmed.tests, [])
  assert.equal(warmed.warm, true)
})

test('projectInput accepts file and test count boundaries', (t) => {
  const maxRoot = tempDir(t)
  const maxRows = [{ path: 'src/max.js', text: 'a'.repeat(48 * 1024) }]
  const maxCoding = projectInput(makePreview(maxRoot, maxRows), models)
  assert.equal(maxCoding.source, sha256(encodeProject(maxRows)))

  const tests = Array.from({ length: 12 }, (_, i) => `src/t${i}.test.js`).sort()
  const editable = Array.from({ length: 116 }, (_, i) => `src/u${i}.js`)
  const rows = [...tests, ...editable].map(path => ({ path, text: 'export const x = 1\n' }))
  const coding = projectInput(makePreview(tempDir(t), rows), models, { test: true })
  assert.equal(coding.files.length, 128)
  assert.deepEqual(coding.tests, tests)
})

test('projectInput rejects manifest, retained-content and test-selection failures', (t) => {
  const root = tempDir(t)
  const goodRows = [{ path: 'src/app.js', text: 'export const app = 1\n' }]
  const goodPreview = makePreview(root, goodRows)
  assert.doesNotThrow(() => projectInput(goodPreview, models))

  assert.throws(() => projectInput(null, models))
  assert.throws(() => projectInput({ input: { files: [] }, retained: root }, models))
  assert.throws(() => projectInput(inputPreview(root, goodPreview.input.files, '0'.repeat(64)), models))

  const rejectInput = (files) => assert.throws(() => projectInput(inputPreview(root, files), models))
  rejectInput([manifestRow('../a.js', 'x')])
  rejectInput([manifestRow('/tmp/a.js', 'x')])
  rejectInput([manifestRow('src/-app.js', 'x')])
  rejectInput([manifestRow('src/.hidden.js', 'x')])
  rejectInput([manifestRow('node_modules/app.js', 'x')])
  rejectInput([manifestRow('src/app.exe', 'x')])
  rejectInput([manifestRow('src/app.js', 'x', { mode: 0o100755 })])
  rejectInput([manifestRow('src/app.js', 'x', { mode: 0o120000 })])
  rejectInput([manifestRow('src/app.js', 'x', { size: 0 })])
  rejectInput([manifestRow('src/app.js', 'x', { size: 48 * 1024 + 1 })])
  rejectInput([manifestRow('src/app.js', 'x', { sha256: 'xyz' })])
  rejectInput([manifestRow('src/app.js', 'x', { extra: true })])
  rejectInput([{ mode: 0o100644, path: 'src/app.js', size: 1, sha256: sha256('x') }])
  rejectInput([manifestRow('src/b.js', 'b'), manifestRow('src/a.js', 'a')])
  rejectInput([manifestRow('src/a.js', 'a'), manifestRow('src/a.js', 'b')])
  rejectInput([manifestRow('src/App.js', 'a'), manifestRow('src/app.js', 'b')].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))))
  rejectInput(Array.from({ length: 129 }, (_, i) => manifestRow('src/f' + String(i + 1).padStart(2, '0') + '.js', 'x')))
  rejectInput(['src/a.js', 'src/b.js', 'src/c.js'].map((path) => manifestRow(path, 'x'.repeat(44000))))

  const mismatchRoot = tempDir(t)
  const mismatchRows = [{ path: 'src/app.js', text: 'export const app = 1\n' }]
  const mismatchPreview = makePreview(mismatchRoot, mismatchRows)
  writeFileSync(join(mismatchRoot, 'src', 'app.js'), 'export const app = 2\n')
  assert.throws(() => projectInput(mismatchPreview, models))

  const emptyRoot = tempDir(t)
  assert.throws(() => projectInput(makePreview(emptyRoot, [{ path: 'src/empty.js', text: '' }]), models))
  const blankRoot = tempDir(t)
  assert.throws(() => projectInput(makePreview(blankRoot, [{ path: 'src/blank.js', text: '   \n' }]), models))
  const nulRoot = tempDir(t)
  writeRows(nulRoot, [{ path: 'src/nul.js', text: 'const a = 1\n' }])
  const nulRows = [{ path: 'src/nul.js', text: 'const a = 1\0\n' }]
  writeFileSync(join(nulRoot, 'src', 'nul.js'), Buffer.from(nulRows[0].text, 'utf8'))
  assert.throws(() => projectInput(inputPreview(nulRoot, manifest(nulRows)), models))
  const badRoot = tempDir(t)
  writeFileSync(join(badRoot, 'src.js'), Buffer.from([0xc3, 0x28]))
  const badManifest = [{ path: 'src.js', mode: 0o100644, size: 2, sha256: sha256(Buffer.from([0xc3, 0x28])) }]
  assert.throws(() => projectInput(inputPreview(badRoot, badManifest), models))

  const linkRoot = tempDir(t)
  const linkRows = [{ path: 'src/app.js', text: 'export const app = 1\n' }]
  const linkPreview = makePreview(linkRoot, linkRows)
  writeRows(linkRoot, [{ path: 'src/real.js', text: linkRows[0].text }])
  unlinkSync(join(linkRoot, 'src', 'app.js'))
  symlinkSync(join(linkRoot, 'src', 'real.js'), join(linkRoot, 'src', 'app.js'))
  assert.throws(() => projectInput(linkPreview, models))

  const execRoot = tempDir(t)
  const execRows = [{ path: 'src/app.js', text: 'export const app = 1\n' }]
  const execPreview = makePreview(execRoot, execRows)
  chmodSync(join(execRoot, 'src', 'app.js'), 0o755)
  assert.throws(() => projectInput(execPreview, models))

  const noTestsRoot = tempDir(t)
  const noTestsPreview = makePreview(noTestsRoot, [{ path: 'src/app.js', text: 'export const app = 1\n' }])
  assert.throws(() => projectInput(noTestsPreview, models, { test: true }))

  const onlyTestRoot = tempDir(t)
  const onlyTestPreview = makePreview(onlyTestRoot, [{ path: 'src/only.test.js', text: 'console.log(1)\n' }])
  assert.throws(() => projectInput(onlyTestPreview, models, { test: true }))

  const manyRoot = tempDir(t)
  const manyTests = Array.from({ length: 13 }, (_, i) => 'src/t' + String(i + 1).padStart(2, '0') + '.test.js')
  const manyRows = [...manyTests, 'src/only.js'].sort().map((path) => ({ path, text: 'export const x = 1\n' }))
  assert.throws(() => projectInput(makePreview(manyRoot, manyRows), models, { test: true }))

  const optionRoot = tempDir(t)
  const optionPreview = makePreview(optionRoot, [{ path: 'src/app.js', text: 'export const app = 1\n' }])
  assert.throws(() => projectInput(optionPreview, models, null))
  assert.throws(() => projectInput(optionPreview, models, { test: 'yes' }))
  assert.throws(() => projectInput(optionPreview, models, { warm: 1 }))
  assert.throws(() => projectInput(optionPreview, models, { test: true, retry: true }))
  assert.throws(() => projectInput(optionPreview, { main: models.main, implementer: models.implementer }))
  assert.throws(() => projectInput(optionPreview, { ...models, extra: 'x' }))
  assert.throws(() => projectInput(optionPreview, { ...models, implementer: 'unknown/model' }))
  assert.throws(() => projectInput(optionPreview, { ...models, verifier: models.implementer }))
})
