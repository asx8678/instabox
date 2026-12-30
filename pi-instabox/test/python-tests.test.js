import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runPython } from '../remote/python-tests.mjs'

const tests = ['checks/test_math.py', 'values_test.py']
const passing = `import unittest
from values import total
class Values(unittest.TestCase):
    def test_total(self):
        self.assertEqual(total([2, 3]), 5)
`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'piib-python-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'checks'))
  writeFileSync(join(root, 'values.py'), 'def total(values): return sum(values)\n')
  writeFileSync(join(root, 'README.md'), 'not a python source')
  writeFileSync(join(root, tests[0]), `import unittest, os, js
from values import total
class Math(unittest.TestCase):
    def test_staging(self):
        self.assertEqual(total(range(4)), 6)
        self.assertFalse(os.path.exists('README.md'))
        self.assertFalse(hasattr(js, 'process'))
        self.assertFalse(hasattr(js, 'fetch'))
`)
  writeFileSync(join(root, tests[1]), passing)
  return root
}

test('Python runs both naming conventions with local imports and only staged Python sources', async t => {
  const root = fixture(t)
  assert.equal(await runPython(root, tests), true)
  writeFileSync(join(root, 'values.py'), 'def total(values): return 6\n')
  assert.equal(await runPython(root, tests), false)
})

test('Python rejects malformed, partial, duplicated and symlinked selections', async t => {
  const root = fixture(t)
  for (const files of [null, [], [tests[0]], [...tests, tests[0]], ['values.py'],
    ['../test_math.py', tests[1]], [tests[0], '--help'], [tests[0], null]]) {
    assert.equal(await runPython(root, files), false)
  }
  symlinkSync('values.py', join(root, 'alias.py'))
  assert.equal(await runPython(root, tests), false)
})

test('one passing module cannot mask empty, skipped, expected-failure or early-exit tests', async t => {
  const root = fixture(t)
  for (const source of [
    'print("unittest:pass")\n',
    passing.replace('    def', '    @unittest.skip("later")\n    def'),
    passing.replace('    def', '    @unittest.expectedFailure\n    def').replace(']), 5', ']), 0'),
    'raise SystemExit(0)\n',
    'print("x" * 270000)\n' + passing,
  ]) {
    writeFileSync(join(root, tests[1]), source)
    assert.equal(await runPython(root, tests), false, source)
  }
})
