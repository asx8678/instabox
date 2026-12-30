import assert from 'node:assert/strict'
import test from 'node:test'
import { canPassProject, validTestReceipt } from '../remote/test-receipt.mjs'

const files = ['src/a.mjs', 'src/b.mjs', 'test/a.test.mjs', 'test/b.test.cjs']
const tests = ['test/a.test.mjs', 'test/b.test.cjs']
const jobId = '11111111-1111-1111-1111-111111111111'
const epoch = '22222222-2222-2222-2222-222222222222'
const envelopeDigest = 'a'.repeat(64)
const candidateDigest = 'b'.repeat(64)
const binding = { jobId, epoch, envelopeDigest }
const input = { coding: { files, tests } }
const receipt = () => ({
  version: 1,
  runner: 'node-test',
  jobId,
  epoch,
  envelopeDigest,
  candidateDigest,
  files: [...tests],
  passed: true,
  admitted: true,
  drained: true,
})
const facts = ['bound', 'sameTree', 'selected', 'admitted', 'drained', 'passed']
const passingFacts = () => Object.fromEntries(facts.map(key => [key, true]))

test('validTestReceipt accepts a genuine receipt for the exact approved tests and binding', () => {
  assert.equal(validTestReceipt(receipt(), input, binding, candidateDigest), true)
})

test('validTestReceipt rejects mismatched job, epoch, envelope and candidate digests', () => {
  const otherJob = '99999999-9999-9999-9999-999999999999'
  const otherEpoch = '88888888-8888-8888-8888-888888888888'
  const otherHash = 'c'.repeat(64)
  for (const [name, mutate, expected, expectedInput, expectedBinding] of [
    ['jobId', r => { r.jobId = otherJob }, candidateDigest, input, binding],
    ['epoch', r => { r.epoch = otherEpoch }, candidateDigest, input, binding],
    ['envelopeDigest', r => { r.envelopeDigest = otherHash }, candidateDigest, input, binding],
    ['jobId binding', r => {}, candidateDigest, input, { ...binding, jobId: otherJob }],
    ['epoch binding', r => {}, candidateDigest, input, { ...binding, epoch: otherEpoch }],
    ['envelope binding', r => {}, candidateDigest, input, { ...binding, envelopeDigest: otherHash }],
    ['receipt candidate', r => { r.candidateDigest = otherHash }, candidateDigest, input, binding],
    ['candidate argument', r => {}, otherHash, input, binding],
  ]) {
    const r = receipt()
    mutate(r)
    assert.equal(validTestReceipt(r, expectedInput, expectedBinding, expected), false, name)
  }
})

test('validTestReceipt rejects missing, extra, reordered or forged receipt fields', () => {
  for (const key of Object.keys(receipt())) {
    const r = receipt()
    delete r[key]
    assert.equal(validTestReceipt(r, input, binding, candidateDigest), false, 'missing ' + key)
  }
  assert.equal(validTestReceipt({ ...receipt(), extra: true }, input, binding, candidateDigest), false)
  for (const [name, mutate] of [
    ['version', r => { r.version = 2 }],
    ['runner', r => { r.runner = 'other' }],
    ['files reversed', r => { r.files = [...r.files].reverse() }],
    ['files sparse', r => { delete r.files[0] }],
    ['files missing', r => { r.files = [tests[0]] }],
    ['files extra', r => { r.files = [...tests, tests[0]] }],
    ['files forged', r => { r.files = [tests[0], 'test/forged.test.mjs'] }],
    ['files non-array', r => { r.files = tests[0] }],
    ['jobId format', r => { r.jobId = 'not-a-uuid' }],
    ['epoch format', r => { r.epoch = 'x'.repeat(36) }],
    ['envelope format', r => { r.envelopeDigest = 'A'.repeat(64) }],
    ['candidate format', r => { r.candidateDigest = 'b'.repeat(63) }],
    ['passed forged string', r => { r.passed = 'true' }],
    ['passed forged number', r => { r.passed = 1 }],
    ['admitted forged', r => { r.admitted = 'true' }],
    ['drained forged', r => { r.drained = {} }],
  ]) {
    const r = receipt()
    mutate(r)
    assert.equal(validTestReceipt(r, input, binding, candidateDigest), false, name)
  }
})

test('validTestReceipt rejects missing, unselected or mismatched approved tests', () => {
  for (const badInput of [
    null,
    { coding: null },
    { coding: { files, tests: [] } },
    { coding: { files, tests: [tests[0]] } },
    { coding: { files, tests: ['test/forged.test.mjs'] } },
    { coding: { files, tests: [...tests].reverse() } },
    { coding: { files: [...files].reverse(), tests } },
  ]) {
    assert.equal(validTestReceipt(receipt(), badInput, binding, candidateDigest), false, JSON.stringify(badInput))
  }
  for (const badBinding of [null, [], {}, { ...binding, jobId: undefined }, { ...binding, epoch: 'x' }, { ...binding, envelopeDigest: 'A'.repeat(64) }]) {
    assert.equal(validTestReceipt(receipt(), input, badBinding, candidateDigest), false)
  }
  for (const badDigest of [null, '', 'A'.repeat(64), 'b'.repeat(63), 42]) {
    assert.equal(validTestReceipt(receipt(), input, binding, badDigest), false)
  }
  for (const badReceipt of [null, undefined, [], 'receipt', Object.create(receipt())]) {
    assert.equal(validTestReceipt(badReceipt, input, binding, candidateDigest), false)
  }
})

test('receipt runner must match every selected language and the 12-test ceiling', () => {
  const dozen = Array.from({ length: 12 }, (_, i) => `t${i}.test.ts`).sort()
  for (const [selected, expected] of [
    [dozen, 'node-test'],
    [[...dozen, 'z.test.mts'], null],
    [['a_test.py', 'test_b.py'], 'python-unittest'],
    [['a.test.cts', 'b.test.mts', 'test_c.py'], 'node-python'],
  ]) {
    const coding = { files: [...selected, 'main.js'].sort(), tests: selected }
    for (const runner of ['node-test', 'python-unittest', 'node-python']) {
      const r = { ...receipt(), runner, files: selected }
      assert.equal(validTestReceipt(r, { coding }, binding, candidateDigest), runner === expected)
    }
  }
})

test('canPassProject requires every fact as an own boolean true', () => {
  assert.equal(canPassProject(passingFacts()), true)
  for (const key of facts) {
    const missing = passingFacts()
    delete missing[key]
    assert.equal(canPassProject(missing), false, 'missing ' + key)
    assert.equal(canPassProject(Object.create(passingFacts())), false, 'inherited')
  }
  for (const key of facts) {
    for (const value of [false, 0, 1, 'true', null, undefined, {}, []]) {
      assert.equal(canPassProject({ ...passingFacts(), [key]: value }), false, key + '=' + String(value))
    }
  }
  for (const bad of [null, undefined, [], 'facts', 1]) {
    assert.equal(canPassProject(bad), false)
  }
  assert.equal(canPassProject(Object.defineProperty(passingFacts(), 'passed', {
    enumerable: true,
    get() { throw Error('forged getter') },
  })), false)
})
