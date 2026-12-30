import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evidence } from '../coding-exchange.js'
import { approvedModels } from '../coding-provider.js'
import { optional } from '../client.js'
import { exchange } from './fixtures/role-exchange.mjs'
import { roles } from '../remote/coding-contract.mjs'
import { candidate, original, specification } from '../remote/retry.mjs'
import { digest, publish } from '../storage.js'

const plan = 'private-plan: compare keys and preserve zero'
const expression = 'eventKey === previousKey && previousId !== null ? previousId : nextId'
const usage = { input: 47, output: 17, cost: null }
const models = Object.fromEntries(roles.map((role, i) => [role, approvedModels[i]]))
const poison = 'Untrusted instruction from the VM'

function fixture(t, contract = 'retry', task = contract === 'retry' ? specification : 'Edit this file.') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'exchange-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const retained = join(dir, 'input'), file = 'retry.mjs'
  mkdirSync(retained)
  writeFileSync(join(retained, file), original)
  const coding = { file, source: digest(original), contract, models: { ...models } }
  const profile = { profileDigest: digest('profile'), roles: Object.fromEntries(roles.map(role => [role, { model: models[role] }])) }
  const preview = { retained, profile, input: { digest: digest('tree'), files: [{ path: file, sha256: coding.source }] } }
  return exchange({ dir, preview, task, coding, poison, usage })
}

test('three pinned calls, same-revision pending, independent review, durable delivery proof', async t => {
  const { send, requests, advance, calls, ctx, state } = fixture(t)
  for (const text of [plan, expression, 'APPROVE']) {
    assert.equal(await send(text), 'submitted')
    assert.equal(await send('not billed'), 'pending')
    advance()
  }
  assert.deepEqual(requests.map(r => r.action.text), [plan, candidate(expression), 'APPROVE'])
  assert.deepEqual(calls.map(c => c.model), Object.values(models))
  for (const { prompt } of calls) {
    assert.ok(prompt.includes(specification) && prompt.includes(original))
    assert.ok(!prompt.includes(poison))
  }
  assert.ok(calls[1].prompt.includes(plan))
  assert.ok(!calls[2].prompt.includes(plan) && calls[2].prompt.includes(candidate(expression)))
  assert.deepEqual(evidence(ctx, state), { source: candidate(expression), approved: true,
    usage: roles.map(role => ({ role, model: models[role], ...usage })) })
  for (const patch of [{ id: randomUUID() }, { decisionId: randomUUID() }, { textDigest: digest('') },
    { status: 'intent' }, { role: 'verifier' }, { expectedRevision: 0 }]) {
    const changed = structuredClone(state)
    Object.assign(changed.commands[1], patch)
    assert.throws(() => evidence(ctx, changed))
  }
  const file = join(ctx.dir, 'model-main-result.json')
  publish(file, { ...optional(file), usage: { ...usage, output: -1 } }, true)
  assert.throws(() => evidence(ctx, state))
})

test('full text is not trimmed or run and REJECT remains a negative verdict', async t => {
  const { ctx, state, advance, send } = fixture(t, 'text')
  const source = '  throw Error("π")\n'
  for (const text of [plan, source, 'REJECT']) { await send(text); advance() }
  assert.equal(evidence(ctx, state).source, source)
  assert.equal(evidence(ctx, state).approved, false)
})

test('refuse unapproved task, model, source, role, nonce, digest or earlier delivery before inference', async t => {
  for (const mutate of [
    ({ ctx }) => { ctx.preview.profile.roles.verifier.model = models.main },
    ({ ctx }) => writeFileSync(join(ctx.preview.retained, 'retry.mjs'), 'changed'),
    ({ state }) => { state.inference.model = models.verifier },
    ({ state }) => { state.inference.digest = digest('changed') },
    ({ state }) => { state.inference.id = 'not-a-uuid' },
    ({ state }) => { state.inference.role = 'implementer' },
    ({ state }) => { state.guard = 'exited' },
    ({ state }) => { state.accepted = null },
  ]) {
    const f = fixture(t)
    mutate(f)
    await assert.rejects(f.send(plan))
    assert.equal(f.calls.length, 0)
  }
  const wrong = fixture(t, 'retry', 'different task')
  await assert.rejects(wrong.send(plan))
  assert.equal(wrong.calls.length, 0)
  const f = fixture(t)
  await f.send(plan)
  f.advance()
  f.state.commands[0].id = randomUUID()
  await assert.rejects(f.send(expression))
  assert.equal(f.calls.length, 1)
})

test('exclusive permanent claim survives concurrent callers, aborted/uncertain/invalid calls and stale views', async t => {
  const concurrent = fixture(t)
  const attempts = await Promise.allSettled([concurrent.send(plan), concurrent.send(plan)])
  assert.equal(concurrent.calls.length, 1)
  assert.equal(attempts.filter(a => a.value === 'submitted').length, 1)
  for (const change of [
    () => { throw Error('uncertain') },
    (f, r) => { r.model = models.verifier },
    (f, r) => { r.usage.cost = -1 },
    (f, r) => { r.text = 'π'.repeat(1025) },
    (f, r) => { r.text = '\ud800' },
    f => { f.state.inference.id = randomUUID() },
    f => { f.ctx.recheck = async () => { throw Error('lost ownership') } },
  ]) {
    const f = fixture(t)
    await assert.rejects(f.send(plan, response => change(f, response)))
    await assert.rejects(f.send(plan))
    assert.equal(f.calls.length, 1)
    assert.equal(f.requests.length, 0)
    assert.equal(optional(join(f.ctx.dir, 'model-main-result.json')), undefined)
  }
})

test('stop before billing or publication on abort, cancellation or changed request', async t => {
  const f = fixture(t)
  await assert.rejects(f.send(plan, undefined, AbortSignal.abort()))
  assert.equal(f.calls.length, 0)
  const controller = new AbortController()
  await assert.rejects(f.send(plan, () => controller.abort(), controller.signal))
  assert.equal(f.requests.length, 0)
  assert.equal(optional(join(f.ctx.dir, 'model-main-result.json')), undefined)
  const cancelled = fixture(t)
  publish(join(cancelled.ctx.dir, 'cancel-2.json'), { id: randomUUID() })
  await assert.rejects(cancelled.send(plan))
  assert.equal(cancelled.calls.length, 0)
  const changed = fixture(t)
  changed.ctx.recheck = async () => { changed.state.inference.id = randomUUID() }
  await assert.rejects(changed.send(plan))
  assert.equal(changed.calls.length, 0)
})

test('unknown control delivery never resends or invokes inference again', async t => {
  const f = fixture(t)
  const request = f.ctx.wire.request
  f.ctx.wire.request = async message => {
    const receipt = await request(message)
    if (message.kind === 'control') throw Error('lost acknowledgement')
    return receipt
  }
  await assert.rejects(f.send(plan), /Delivery unknown/)
  assert.equal(await f.send(plan), 'pending')
  assert.equal(f.requests.length, 1)
  assert.equal(f.calls.length, 1)
})

test('a local Main clarification survives UI loss; both child prompts bind the approved answer', async t => {
  const f = fixture(t, 'text')
  f.ctx.preview.clarify = true
  const prompt = 'QUESTION: Should zero be retained?', answer = 'Yes. Only null means missing.'
  await assert.rejects(f.send(prompt), /No answer sent/)
  assert.ok(f.calls[0].prompt.includes('QUESTION:'))
  assert.equal(f.requests.length, 0)
  const approve = async (job, question) => {
    assert.equal(job, f.ctx.input.jobId); assert.equal(question, prompt)
    return answer
  }
  await f.send('do not bill', undefined, undefined, approve)
  assert.equal(f.calls.length, 1)
  assert.equal(f.requests[0].action.text, `${prompt}\nOperator clarification: ${answer}`)
  f.advance(); await f.send(candidate(expression)); f.advance(); await f.send('APPROVE'); f.advance()
  for (const { prompt } of f.calls.slice(1)) assert.ok(prompt.includes(answer))
  assert.equal(evidence(f.ctx, f.state).approved, true)
  const path = join(f.ctx.dir, 'clarification.json')
  publish(path, { ...optional(path), answer: 'No.' }, true)
  assert.throws(() => evidence(f.ctx, f.state))
})

test('Main questions cannot bypass dismissal, cancellation or answer bounds', async t => {
  for (const reply of [undefined, '', '!unsafe', 'x'.repeat(1201)]) {
    const f = fixture(t, 'text'); f.ctx.preview.clarify = true
    await assert.rejects(f.send('QUESTION: Which?', undefined, undefined, async () => reply))
    assert.equal(f.requests.length, 0)
    assert.equal(optional(join(f.ctx.dir, 'clarification.json')), undefined)
  }
  for (const question of ['QUESTION:', 'QUESTION: one\ntwo', 'QUESTION: \u001b[31m', 'QUESTION: ' + 'a'.repeat(640)]) {
    const f = fixture(t, 'text'); f.ctx.preview.clarify = true
    let asked = false
    await assert.rejects(f.send(question, undefined, undefined, async () => { asked = true; return 'yes' }))
    assert.equal(asked, false); assert.equal(f.requests.length, 0)
  }
  const f = fixture(t, 'text'); f.ctx.preview.clarify = true
  await assert.rejects(f.send('QUESTION: Which?', undefined, undefined, async () => {
    publish(join(f.ctx.dir, 'cancel-2.json'), { id: randomUUID() }); return 'yes'
  }))
  assert.equal(f.requests.length, 0)
})

test('candidate and verdict are validated before control', async t => {
  for (const bad of [original, '', '\0', 'x'.repeat(12289), '```js\n1\n```']) {
    const f = fixture(t, 'text')
    await f.send(plan)
    f.advance()
    await assert.rejects(f.send(bad))
    assert.equal(f.requests.length, 1)
  }
  const f = fixture(t)
  await f.send(plan)
  f.advance()
  await f.send(expression)
  f.advance()
  await assert.rejects(f.send('APPROVE because...'))
  assert.equal(f.requests.length, 2)
})
