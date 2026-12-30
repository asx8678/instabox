import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { codingInput } from '../coding.js'
import { codingReview } from '../coding-review.js'
import { observe } from '../client.js'
import { claimJob, openJournal } from '../jobs.js'
import { envelope, request, packageResult, stage } from '../protocol.js'
import { previewProfile } from '../profiles.js'
import { digest, publish } from '../storage.js'
import { packInput } from '../transfer.js'
import { manifestTree } from '../workspace.js'
import { codingControl } from '../remote/coding-control.mjs'
import { autonomousController } from '../remote/autonomous.mjs'
import { decodeProject, readProject } from '../remote/project.mjs'

const profile = previewProfile(JSON.parse(readFileSync(new URL('fixtures/autonomous.json', import.meta.url))))
const task = 'Fix the function to double its argument.'
const patch = [{ path: 'src/double.ts', text: 'export function double(x: number) { return x * 2 }\n' }]
const answers = ['Multiply by two.', JSON.stringify(patch), 'APPROVE']
async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'piib-detach-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const local = join(root, 'local'), retained = join(local, 'input'), dir = join(root, 'guest')
  mkdirSync(join(retained, 'src'), { recursive: true, mode: 0o700 })
  writeFileSync(join(retained, 'untouched.txt'), 'not-for-prompts')
  writeFileSync(join(retained, 'src/double.ts'), 'export function double(x: number) { return x }\n')
  const preview = { profile, retained, input: await manifestTree(retained), projectV2: true }
  const coding = codingInput(preview, task, { autonomous: true, focus: ['src/'] })
  const archive = await packInput(retained, preview.input, join(local, 'input.bin'))
  const { input, binding } = envelope({ jobId: randomUUID(), task, machineId: 'm_test', tag: 'a'.repeat(16),
    imageDigest: profile.imageDigest, releaseDigest: digest('app'), inputDigest: preview.input.digest, archive,
    profileDigest: profile.profileDigest, deadline: Date.now() + 300_000, coding })
  publish(join(local, 'input.json'), input)
  await stage(dir, local, input.jobId, binding, input.releaseDigest)
  assert.ok(claimJob(dir, binding.envelopeDigest))
  const journal = openJournal(dir, binding.envelopeDigest), { state, record } = journal
  const rpcId = randomUUID(), { attempt, epoch, sessionId } = input
  record('accepted', { execution: 'running', rpcId, accepted: { attempt, epoch, sessionId, disposition: 'started', rpcId, at: Date.now() } })
  const tree = join(dir, 'work/repo'), controller = codingControl(coding, state, record)
  const ask = role => controller.event({ type: 'piib_inference', id: randomUUID(), role, model: coding.models[role],
    digest: digest(readProject(tree, coding.files)), ...(role === 'verifier' && { implementation: 'implementation-1' }) })
  const ctx = { dir: local, input, binding, preview, wire: { async request(body) {
    assert.equal(body.kind, 'view')
    return request(dir, input.jobId, body)
  } } }
  return { dir, tree, input, binding, state, record, ctx, controller, ask }
}

test('no host polling or control until sealed: three guest claims, replay and exact focused review', async t => {
  const { dir, tree, input, binding, state, record, ctx, controller, ask } = await fixture(t)
  let calls = 0
  const broker = autonomousController(dir, input, state, record, async ({ model, prompt }) => {
    assert.doesNotMatch(prompt, /not-for-prompts/)
    assert.equal(state.commands.at(-1).status, 'intent')
    return { model, text: answers[calls++], usage: { input: 8, output: 9, cost: null } }
  })
  for (const role of ['main', 'implementer', 'verifier']) {
    ask(role)
    assert.equal(broker.next(), undefined)
    assert.equal(broker.next(), undefined)
    await setImmediate()
    await controller.answer(broker.next(), { async send({ text }) {
      if (role === 'implementer') for (const row of decodeProject(text, input.coding.files)) writeFileSync(join(tree, row.path), row.text)
    } })
  }
  assert.equal(calls, 3)
  controller.event({ type: 'piib_result', implementation: 'implementation-1', verifier: 'verifier-1',
    digest: digest(readProject(tree, input.coding.files)), verdict: 'APPROVE', tests: null })
  record('settled', { execution: 'settled' })
  broker.stop()
  publish(join(dir, 'guard.json'), { state: 'exited', binding, pid: process.pid, reportedAt: Date.now(), deadline: input.deadline })
  writeFileSync(join(tree, 'untouched.txt'), 'tamper before sealing')
  await assert.rejects(packageResult(dir))
  writeFileSync(join(tree, 'untouched.txt'), 'not-for-prompts')
  await packageResult(dir)
  // The first host observation is the completed job, never an inference request.
  const final = await observe(ctx)
  assert.equal(final.sealed, true)
  const receipt = await codingReview(ctx, final, tree)
  assert.equal(receipt.verdict, 'APPROVE')
  assert.equal(receipt.usage.length, 3)
  const altered = structuredClone(final)
  altered.state.remotePlan += 'x'
  await assert.rejects(codingReview(ctx, altered, tree))
  writeFileSync(join(tree, 'untouched.txt'), 'unexpected edit')
  final.result.candidateDigest = (await manifestTree(tree)).digest
  await assert.rejects(codingReview(ctx, final, tree))
})

test('provider intent survives cancellation without a second invocation or late dispatch', async t => {
  const { dir, input, state, record, ask } = await fixture(t)
  const deferred = Promise.withResolvers()
  let providerSignal, calls = 0
  const broker = autonomousController(dir, input, state, record, ({ signal }) => {
    calls++; providerSignal = signal; return deferred.promise
  })
  ask('main')
  broker.next(); broker.next(); broker.stop()
  assert.equal(providerSignal.aborted, true)
  deferred.resolve({ text: answers[0], model: input.coding.models.main, usage: { input: 5, output: 1, cost: null } })
  await setImmediate()
  assert.equal(broker.next(), undefined)
  assert.equal(calls, 1)
  assert.equal(state.commands[0].status, 'intent')
  assert.equal(state.autonomousReceipts, undefined)
  assert.throws(() => autonomousController(dir, input, state, record))
})
