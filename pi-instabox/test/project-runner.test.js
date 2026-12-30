import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runTests } from '../remote/test-runner.mjs'

const entry = 'spec/example.test.mjs'
const passing = `test('arithmetic', () => assert.equal(2 + 2, 4))`

function fixture(t, body) {
  const base = mkdtempSync(join(tmpdir(), 'piib-runner-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'repo')
  mkdirSync(join(root, 'spec'), { recursive: true })
  const source = `import test from 'node:test'
import assert from 'node:assert/strict'
${body}
`
  writeFileSync(join(root, entry), source)
  return { base, root, source }
}

test('project runner executes only selected ESM tests and resolves local imports', async t => {
  const { root } = fixture(t, `import { add } from '../add.mjs'
test('sum', () => assert.equal(add(1, 2), 3))`)
  writeFileSync(join(root, 'add.mjs'), 'export const add = (a, b) => a + b')
  const other = 'other.test.mjs'
  writeFileSync(join(root, other), `import test from 'node:test'
import assert from 'node:assert/strict'
test('fails', () => assert.equal(1, 2))`)
  assert.equal(await runTests(root, [entry]), true)
  assert.equal(await runTests(root, [other, entry]), false)
  writeFileSync(join(root, entry), 'export const empty = true')
  writeFileSync(join(root, other), `import test from 'node:test'; test('real', () => {})`)
  assert.equal(await runTests(root, [other, entry]), false)
})

for (const [name, body] of [
  ['no registered tests', 'export const value = 1'],
  ['a todo alongside a pass', `${passing}\ntest.todo('future')`],
  ['a forged TAP pass and early exit', `console.log('TAP version 13\\n# Subtest: fake\\nok 1 - fake\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1')\nprocess.exit(0)`],
  ['a skip alongside a pass', `${passing}\ntest.skip('pending', () => {})`],
  ['excessive output despite a pass', `${passing}\nprocess.stderr.write('x'.repeat(300 * 1024))`],
]) {
  test(`project runner rejects ${name}`, async t => {
    const { root } = fixture(t, body)
    assert.equal(await runTests(root, [entry]), false)
  })
}

test('project runner accepts strip-only TS, MTS and CTS with JS, not transforms or malformed TS', async t => {
  const { root } = fixture(t, passing)
  writeFileSync(join(root, 'add.ts'), 'export const add = (a: number, b: number): number => a + b')
  const typed = `import test from 'node:test'
import assert from 'node:assert/strict'
import { add } from './add.ts'
test('typed', () => assert.equal(add(1, 2), 3))`
  for (const file of ['a.test.ts', 'b.test.mts']) writeFileSync(join(root, file), typed)
  writeFileSync(join(root, 'c.test.cts'), `const test = require('node:test')
const value: number = 42
test('commonjs', () => require('node:assert/strict').equal(value, 42))`)
  assert.equal(await runTests(root, ['a.test.ts', 'b.test.mts', 'c.test.cts', entry]), true)
  for (const invalid of ['enum Color { Red }', 'const broken: = 2', 'throw Error()']) {
    writeFileSync(join(root, 'a.test.ts'), `${typed}\n${invalid}`)
    assert.equal(await runTests(root, ['a.test.ts']), false)
  }
})

test('project runner requires both Node and Python suites to pass', async t => {
  const { root } = fixture(t, passing)
  const python = 'test_math_sample.py'
  const suite = `import unittest
class Sample(unittest.TestCase):
    def test_sum(self):
        self.assertEqual(1 + 1, 2)
`
  writeFileSync(join(root, python), suite)
  assert.equal(await runTests(root, [entry, python]), true)
  writeFileSync(join(root, python), suite.replace('1 + 1', '0'))
  assert.equal(await runTests(root, [entry, python]), false)
  writeFileSync(join(root, python), suite)
  writeFileSync(join(root, entry), 'export const empty = true')
  assert.equal(await runTests(root, [entry, python]), false)
})

test('project runner enforces sorted selections and focused byte limits', async t => {
  const { root, source } = fixture(t, passing)
  const paths = Array.from({ length: 12 }, (_, i) => `t${i}.test.js`).sort()
  for (const path of paths) writeFileSync(join(root, path), source)
  assert.equal(await runTests(root, paths), true)
  assert.equal(await runTests(root, [...paths].reverse()), false)
  for (const path of paths) writeFileSync(join(root, path), source.padEnd(49152))
  assert.equal(await runTests(root, paths.slice(0, 3)), false)
  writeFileSync(join(root, entry), source.padEnd(49153))
  assert.equal(await runTests(root, [entry]), false)
})

test('project runner denies reading even an existing fixture outside the repository', async t => {
  const { base, root } = fixture(t, `import { readFileSync } from 'node:fs'
test('permission boundary', () => {
  assert.throws(() => readFileSync('../outside.txt'), { code: 'ERR_ACCESS_DENIED' })
})`)
  writeFileSync(join(base, 'outside.txt'), 'fixture')
  assert.equal(await runTests(root, [entry]), true)
})

test('project runner rejects malformed selections and paths before running tests', async t => {
  const { base, root, source } = fixture(t, passing)
  const many = Array.from({ length: 13 }, (_, i) => `case${i}.test.mjs`).sort()
  for (const file of [...many, 'plain.mjs', '-option.test.mjs']) writeFileSync(join(root, file), source)
  writeFileSync(join(base, 'outside.test.mjs'), source)
  symlinkSync(entry, join(root, 'link.test.mjs'))
  symlinkSync('spec', join(root, 'alias'))
  for (const files of [
    null, entry, [], [null], [entry, entry], many, ['missing.test.mjs'],
    ['plain.mjs'], ['-option.test.mjs'], [join(root, entry)], ['../outside.test.mjs'],
    ['spec/../' + entry], ['link.test.mjs'], ['alias/example.test.mjs'],
  ]) {
    assert.equal(await runTests(root, files), false, JSON.stringify(files))
  }
})
