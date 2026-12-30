import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openRegistry } from '../registry.js'
import { fixture, scope } from './fixtures/cloud.mjs'

const codingKey = 'c'.repeat(64)

async function setup(t) {
  const f = fixture(t)
  const { promoted } = await f.promote(await f.build())
  const before = f.creates.length, approvals = []
  // fixture.worker calls allocateWorker with a fresh job ID and the fake provider.
  const allocate = options => f.worker(promoted, { codingKey,
    confirm: async text => { approvals.push(text); return true }, ...options })
  const { entry } = await allocate()
  const row = () => f.db().machines.find(m => m.id === entry.id)
  const mutate = async change => {
    const { db, save } = await openRegistry(f.home, scope)
    change(db.machines.find(m => m.id === entry.id), db)
    save()
  }
  const unpin = () => mutate(m => {
    assert.ok(m.activeJob)
    m.lastJob = m.activeJob
    m.codingHistory = [...(m.codingHistory ?? []), m.activeJob]
    delete m.activeJob
    m.codingReady = true
  })
  const vm = f.machines.get(entry.id)
  assert.equal(vm.autoSuspendAfterSeconds, 600)
  assert.equal(row().codingKey, codingKey)
  assert.equal(row().codingReady, false)
  assert.equal(row().workspace, undefined)
  assert.equal(row().warmProject, undefined)
  assert.equal(row().activeJob, entry.activeJob)
  assert.equal(approvals.length, 1)
  assert.match(approvals[0], /billable/i)
  const oneLaunch = () => assert.equal(f.creates.length, before + 1)
  oneLaunch()
  return { f, allocate, approvals, vm, row, mutate, unpin, oneLaunch }
}

test('warm coding pins the same worker after approval, running or paused', async t => {
  const { f, allocate, approvals, vm, row, unpin, oneLaunch } = await setup(t)
  const expiry = vm.deleteAt
  for (const state of ['running', 'paused']) {
    const previous = row().activeJob
    await unpin()
    vm.state = state
    vm.runtime.ready = state === 'running'
    const { entry } = await allocate()
    assert.equal(entry.id, vm.id)
    assert.equal(row().lastJob, previous)
    assert.notEqual(entry.activeJob, previous)
    assert.ok(entry.activeJob)
    assert.equal(row().activeJob, entry.activeJob)
    assert.equal(row().codingReady, false)
    assert.equal(vm.state, 'running')
    assert.equal(vm.deleteAt, expiry)
    assert.equal(f.flags.resumes ?? 0, state === 'paused' ? 1 : 0)
    assert.ok(approvals.at(-1).includes(vm.id))
    oneLaunch()
  }
  assert.equal(approvals.length, 3)
})

for (const [reason, change] of Object.entries({
  busy: () => {},
  'stop unconfirmed': ({ mutate }) => mutate(m => { m.codingReady = false }),
  ambiguous: ({ mutate }) => mutate((m, db) => db.machines.push({ ...m, id: 'm_other' })),
  'lost job history': ({ mutate }) => mutate(m => { delete m.codingHistory }),
  'key drift': ({ mutate }) => mutate(m => { m.codingKey = 'd'.repeat(64) }),
  'identity mismatch': ({ vm }) => { vm.metadata.piib = 'other' },
  'idle policy drift': ({ vm }) => { vm.autoSuspendAfterSeconds = 601 },
  'snapshot drift': ({ vm }) => { vm.snapshot.id = 'sn_other' },
  'insufficient lifetime': ({ vm }, t) => {
    t.mock.method(Date, 'now', () => Date.parse(vm.deleteAt) - 49 * 60_000)
  },
})) {
  test(`warm coding refuses ${reason} without another billable launch`, async t => {
    const ctx = await setup(t)
    if (reason !== 'busy') await ctx.unpin()
    await change(ctx, t)
    const pin = ctx.row().activeJob
    await assert.rejects(ctx.allocate())
    assert.equal(ctx.row().activeJob, pin)
    assert.equal(ctx.approvals.length, 1)
    assert.equal(ctx.f.flags.resumes, undefined)
    ctx.oneLaunch()
  })
}

test('eight approvals exhaust a coding worker without a replacement or expiry extension', async t => {
  const { allocate, approvals, unpin, oneLaunch, row } = await setup(t)
  const { deleteAt } = row()
  for (let n = 2; n <= 8; n++) {
    await unpin()
    assert.equal((await allocate()).entry.deleteAt, deleteAt)
    assert.match(approvals.at(-1), new RegExp('task ' + n + '/8'))
  }
  await unpin()
  await assert.rejects(allocate(), /eight-task limit/)
  assert.equal(approvals.length, 8)
  oneLaunch()
})

test('declining reuse or changing identity during confirmation cannot wake or replace a worker', async t => {
  const { allocate, vm, unpin, row, f, oneLaunch } = await setup(t)
  await unpin()
  vm.state = 'suspended'
  let prompts = 0
  for (const accept of [false, true]) {
    await assert.rejects(allocate({ confirm: async () => {
      prompts++
      if (accept) vm.name += '-changed'
      return accept
    } }))
    assert.equal(row().activeJob, undefined)
    assert.equal(f.flags.resumes, undefined)
    oneLaunch()
  }
  assert.equal(prompts, 2)
})

test('lost wake reply blocks retry even when provider now reports running', async t => {
  const { allocate, vm, unpin, f, oneLaunch } = await setup(t)
  await unpin()
  vm.state = 'paused'
  f.flags.lostResume = true
  await assert.rejects(allocate())
  assert.equal(vm.state, 'running')
  await assert.rejects(allocate())
  assert.equal(f.flags.resumes, 1)
  const prior = f.db().machines[0].lastJob, op = f.db().operations[0]
  assert.equal((await f.call('reconcile', op.id)).phase, 'recovered')
  assert.equal(f.db().machines[0].activeJob, undefined)
  assert.equal(f.db().machines[0].codingReady, true)
  assert.equal((await allocate()).entry.lastJob, prior)
  assert.equal(f.flags.resumes, 1)
  oneLaunch()
})
