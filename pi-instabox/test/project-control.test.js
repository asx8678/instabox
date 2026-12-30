import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { codingControl } from '../remote/coding-control.mjs'
import { allowed, roles, route, validCoding } from '../remote/coding-contract.mjs'
import { decodeProject, encodeProject, projectPaths, projectReplacement } from '../remote/project.mjs'
import { digest } from '../storage.js'

const models = { main: allowed[0], implementer: allowed[0], verifier: allowed[1] }
const commands = [{ name: 'fabric' }, { name: 'skill:fabric-exec' }]
const implementation = 'implementer-child-01'
const verifier = 'verifier-child-02'

function projectFixture() {
  const rows = [
    { path: 'a.txt', text: 'alpha\n' },
    { path: 'b.test.mjs', text: "import test from 'node:test'\ntest('locked', () => {})\n" },
    { path: 'util.js', text: 'export const value = 1\n' },
  ]
  const wire = encodeProject(rows)
  return {
    rows, wire,
    coding: { contract: 'project', models, source: digest(wire),
      files: rows.map(row => row.path), tests: ['b.test.mjs'], warm: false },
  }
}

function harness(coding, extra = {}) {
  const state = { accepted: true, execution: 'running', ...extra }
  const records = []
  const record = (type, changes = {}) => { Object.assign(state, changes); records.push({ type, ...changes }) }
  const control = codingControl(coding, state, record)
  const sent = []
  const rpc = { async send(message) { sent.push(message) } }
  const update = (_type, changes = {}) => Object.assign(state, changes)
  control.preflight(roles.map(role => route(coding, role)), commands)
  return { state, records, control, sent, rpc, update }
}

async function atImplementer(coding) {
  const h = harness(coding)
  const mainId = randomUUID()
  h.control.event({ type: 'piib_inference', id: mainId, role: 'main',
    model: coding.models.main, digest: coding.source })
  const mainReceipt = {}
  await h.control.answer({ command: { kind: 'model', decisionId: mainId, text: 'Plan the change.' },
    receipt: mainReceipt, update: h.update }, h.rpc)
  const implId = randomUUID()
  h.control.event({ type: 'piib_inference', id: implId, role: 'implementer',
    model: coding.models.implementer, digest: coding.source })
  return { ...h, coding, mainId, implId, mainReceipt }
}

async function atVerifier(p, replacement) {
  const implReceipt = {}
  await p.control.answer({ command: { kind: 'model', decisionId: p.implId, text: replacement },
    receipt: implReceipt, update: p.update }, p.rpc)
  const verifyId = randomUUID()
  p.control.event({ type: 'piib_inference', id: verifyId, role: 'verifier',
    model: p.coding.models.verifier, digest: digest(replacement), implementation })
  const verifyReceipt = {}
  await p.control.answer({ command: { kind: 'model', decisionId: verifyId, text: 'APPROVE' },
    receipt: verifyReceipt, update: p.update }, p.rpc)
  return { implReceipt, verifyReceipt, verifyId }
}

const resultEvent = (replacement, tests, extra = {}) => ({ type: 'piib_result',
  implementation, verifier, digest: digest(replacement), verdict: 'APPROVE', tests, ...extra })

test('project control sends and reviews the canonical complete project wire', async () => {
  const p = projectFixture()
  assert.ok(validCoding(p.coding))
  assert.ok(projectPaths(p.coding.files, p.coding.tests))
  const answer = JSON.stringify([{ path: 'a.txt', text: 'alpha changed\n' }])
  const candidate = projectReplacement(p.coding, p.wire, answer)
  assert.equal(candidate, encodeProject(decodeProject(candidate, p.coding.files)))
  assert.deepEqual(decodeProject(candidate, p.coding.files).map(row => row.path), p.coding.files)
  assert.equal(decodeProject(candidate, p.coding.files)[1].text, p.rows[1].text)

  const pending = await atImplementer(p.coding)
  const { implReceipt, verifyReceipt, verifyId } = await atVerifier(pending, candidate)
  assert.equal(pending.mainReceipt.textDigest, digest('Plan the change.'))
  assert.equal(implReceipt.role, 'implementer')
  assert.equal(implReceipt.decisionId, pending.implId)
  assert.equal(implReceipt.textDigest, digest(candidate))
  assert.equal(verifyReceipt.textDigest, digest('APPROVE'))
  assert.deepEqual(pending.sent.map(({ id, text }) => ({ id, text })), [
    { id: pending.mainId, text: 'Plan the change.' },
    { id: pending.implId, text: candidate },
    { id: verifyId, text: 'APPROVE' },
  ])
  assert.equal(pending.state.review, undefined)

  pending.control.event(resultEvent(candidate, null))
  assert.deepEqual(pending.state.review, {
    implementation, verifier, digest: digest(candidate), verdict: 'APPROVE', tests: null,
  })
  assert.equal(pending.sent.filter(message => message.type === 'piib_response').length, 3)
})

test('project control accepts canonical bundles over 32 KiB but within 128 KiB', async () => {
  const rows = [{ path: 'a.txt', text: 'a' }, { path: 'b.txt', text: 'b' }]
  const original = encodeProject(rows)
  const coding = { contract: 'project', models, source: digest(original),
    files: rows.map(row => row.path), tests: [], warm: false }
  const changed = [
    { path: 'a.txt', text: 'A'.repeat(24000) },
    { path: 'b.txt', text: 'B'.repeat(24000) },
  ]
  const candidate = projectReplacement(coding, original, JSON.stringify(changed))
  assert.ok(Buffer.byteLength(candidate) > 32 * 1024)
  assert.ok(Buffer.byteLength(candidate) <= 128 * 1024)
  const pending = await atImplementer(coding)
  const implReceipt = {}
  await pending.control.answer({ command: { kind: 'model', decisionId: pending.implId, text: candidate },
    receipt: implReceipt, update: pending.update }, pending.rpc)
  assert.equal(pending.sent.at(-1).text, candidate)
  assert.equal(implReceipt.textDigest, digest(candidate))
})

test('project control rejects noncanonical, unknown, duplicate, bad and oversize replies', async () => {
  const p = projectFixture()
  const changedRows = p.rows.map(row => row.path === 'a.txt' ? { ...row, text: 'alpha changed\n' } : row)
  const pretty = JSON.stringify(changedRows, null, 2)
  const unknown = [...changedRows, { path: 'z.txt', text: 'extra' }]
  const duplicate = [changedRows[0], changedRows[0], ...changedRows.slice(1)]
  const badRows = changedRows.map(row => row.path === 'a.txt' ? { ...row, text: '' } : row)
  const nulRows = changedRows.map(row => row.path === 'a.txt' ? { ...row, text: 'bad\0text' } : row)
  const surrogateRows = changedRows.map(row => row.path === 'a.txt' ? { ...row, text: '\ud800' } : row)
  const extraKey = changedRows.map(row => row.path === 'a.txt' ? { ...row, mode: 0o100644 } : row)
  const unsorted = [...changedRows].reverse()
  const oversized = JSON.stringify([
    { path: 'a.txt', text: 'A'.repeat(45000) },
    { path: 'b.txt', text: 'B'.repeat(45000) },
    { path: 'c.txt', text: 'C'.repeat(45000) },
  ])
  const cases = [
    ['no change', p.wire],
    ['changed subset only', JSON.stringify([{ path: 'a.txt', text: 'alpha changed\n' }])],
    ['noncanonical whitespace', pretty],
    ['unsorted rows', JSON.stringify(unsorted)],
    ['unknown path', JSON.stringify(unknown)],
    ['duplicate path', JSON.stringify(duplicate)],
    ['extra row key', JSON.stringify(extraKey)],
    ['empty text', JSON.stringify(badRows)],
    ['NUL text', JSON.stringify(nulRows)],
    ['unpaired surrogate', JSON.stringify(surrogateRows)],
    ['malformed JSON', '{"path":"a.txt"}'],
    ['not an array', JSON.stringify({ path: 'a.txt', text: 'x' })],
    ['oversize bundle', oversized],
  ]
  for (const [name, answer] of cases) {
    const pending = await atImplementer(p.coding)
    const receipt = {}
    await assert.rejects(pending.control.answer({
      command: { kind: 'model', decisionId: pending.implId, text: answer },
      receipt, update: pending.update,
    }, pending.rpc), /./, name)
    assert.equal(receipt.textDigest, undefined, name)
    assert.equal(pending.sent.some(message => message.type === 'piib_response' && message.id === pending.implId), false, name)
  }
})

test('project control rejects stale nonces, decision ids and verifier child drift', async () => {
  const p = projectFixture()
  const candidate = projectReplacement(p.coding, p.wire,
    JSON.stringify([{ path: 'util.js', text: 'export const value = 2\n' }]))

  const invalidNonce = harness(p.coding)
  assert.throws(() => invalidNonce.control.event({ type: 'piib_inference', id: 'not-a-nonce', role: 'main',
    model: p.coding.models.main, digest: p.coding.source }))
  assert.throws(() => invalidNonce.control.event({ type: 'piib_inference', id: randomUUID(), role: 'main',
    model: p.coding.models.verifier, digest: p.coding.source }))

  const pending = await atImplementer(p.coding)
  assert.throws(() => pending.control.event({ type: 'piib_inference', id: pending.mainId, role: 'implementer',
    model: p.coding.models.implementer, digest: p.coding.source }))
  assert.throws(() => pending.control.event({ type: 'piib_inference', id: randomUUID(), role: 'implementer',
    model: p.coding.models.main, digest: p.coding.source }))
  await assert.rejects(pending.control.answer({
    command: { kind: 'model', decisionId: pending.mainId, text: candidate },
    receipt: {}, update: pending.update,
  }, pending.rpc), /./)

  const implReceipt = {}
  await pending.control.answer({ command: { kind: 'model', decisionId: pending.implId, text: candidate },
    receipt: implReceipt, update: pending.update }, pending.rpc)
  await assert.rejects(pending.control.answer({
    command: { kind: 'model', decisionId: pending.implId, text: candidate },
    receipt: {}, update: pending.update,
  }, pending.rpc), /./)

  assert.throws(() => pending.control.event({ type: 'piib_inference', id: randomUUID(), role: 'verifier',
    model: p.coding.models.verifier, digest: p.coding.source, implementation }))
  const verifyId = randomUUID()
  pending.control.event({ type: 'piib_inference', id: verifyId, role: 'verifier',
    model: p.coding.models.verifier, digest: digest(candidate), implementation })
  await pending.control.answer({ command: { kind: 'model', decisionId: verifyId, text: 'APPROVE' },
    receipt: {}, update: pending.update }, pending.rpc)

  assert.throws(() => pending.control.event(resultEvent(candidate, null,
    { implementation: 'different-child-003' })))
  assert.throws(() => pending.control.event(resultEvent(candidate, null, { verifier: implementation })))
  assert.throws(() => pending.control.event(resultEvent(candidate, null, { verifier: 'short' })))
  assert.throws(() => pending.control.event(resultEvent(candidate, null, { digest: digest(p.coding.source) })))
  assert.throws(() => pending.control.event(resultEvent(candidate, { passed: true, cases: 1 })))
  assert.equal(pending.state.review, undefined)
  pending.control.event(resultEvent(candidate, null))
  assert.equal(pending.state.review.tests, null)
})

test('text and retry paths keep their wire, review tests and 12 KiB limit', async () => {
  const textCoding = { contract: 'text', models, source: digest('old text'), file: 'note.txt' }
  assert.ok(validCoding(textCoding))
  const textPending = await atImplementer(textCoding)
  const oversizedReceipt = {}
  await assert.rejects(textPending.control.answer({
    command: { kind: 'model', decisionId: textPending.implId, text: 'a'.repeat(12 * 1024 + 1) },
    receipt: oversizedReceipt, update: textPending.update,
  }, textPending.rpc), /./)
  assert.equal(oversizedReceipt.textDigest, undefined)
  const exact = 'a'.repeat(12 * 1024)
  const exactReceipt = {}
  await textPending.control.answer({ command: { kind: 'model', decisionId: textPending.implId, text: exact },
    receipt: exactReceipt, update: textPending.update }, textPending.rpc)
  assert.equal(textPending.sent.at(-1).text, exact)
  assert.equal(exactReceipt.textDigest, digest(exact))

  const replacement = 'new text'
  const text = await atImplementer(textCoding)
  const textImpl = {}
  await text.control.answer({ command: { kind: 'model', decisionId: text.implId, text: replacement },
    receipt: textImpl, update: text.update }, text.rpc)
  assert.equal(text.sent.at(-1).text, replacement)
  const textVerifyId = randomUUID()
  text.control.event({ type: 'piib_inference', id: textVerifyId, role: 'verifier',
    model: textCoding.models.verifier, digest: digest(replacement), implementation })
  await text.control.answer({ command: { kind: 'model', decisionId: textVerifyId, text: 'APPROVE' },
    receipt: {}, update: text.update }, text.rpc)
  assert.throws(() => text.control.event(resultEvent(replacement, { passed: true, cases: 1 })))
  text.control.event(resultEvent(replacement, null))
  assert.deepEqual(text.state.review, {
    implementation, verifier, digest: digest(replacement), verdict: 'APPROVE', tests: null,
  })

  const retryCoding = { contract: 'retry', models, source: digest('oldExpression'), file: 'retry.mjs' }
  assert.ok(validCoding(retryCoding))
  const retry = await atImplementer(retryCoding)
  const expression = 'nextExpression'
  const retryImpl = {}
  await retry.control.answer({ command: { kind: 'model', decisionId: retry.implId, text: expression },
    receipt: retryImpl, update: retry.update }, retry.rpc)
  assert.equal(retry.sent.at(-1).text, expression)
  const retryVerifyId = randomUUID()
  retry.control.event({ type: 'piib_inference', id: retryVerifyId, role: 'verifier',
    model: retryCoding.models.verifier, digest: digest(expression), implementation })
  await retry.control.answer({ command: { kind: 'model', decisionId: retryVerifyId, text: 'APPROVE' },
    receipt: {}, update: retry.update }, retry.rpc)
  assert.throws(() => retry.control.event(resultEvent(expression, null)))
  retry.control.event(resultEvent(expression, { passed: true, cases: 7 }))
  assert.deepEqual(retry.state.review, {
    implementation, verifier, digest: digest(expression), verdict: 'APPROVE',
    tests: { passed: true, cases: 7 },
  })
})

test('project coding shape stays distinct from nonproject contracts', () => {
  const p = projectFixture()
  assert.ok(validCoding(p.coding))
  assert.equal(validCoding({ ...p.coding, file: 'a.txt' }), false)
  assert.equal(validCoding({ ...p.coding, tests: ['util.js'] }), false)
  assert.equal(validCoding({ contract: 'text', models, source: p.coding.source, file: 'note.txt',
    files: p.coding.files, tests: [], warm: false }), false)
  assert.equal(validCoding({ contract: 'retry', models, source: p.coding.source, file: 'other.mjs' }), false)
})
