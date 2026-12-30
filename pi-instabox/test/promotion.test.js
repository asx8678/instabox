import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { actions } from '../manager.js'
import { openRegistry } from '../registry.js'
import { scope, fixture } from './fixtures/cloud.mjs'

test('a mismatched or absent restored Linux service receipt blocks promotion and still cleans the clone', async t => {
  const f = fixture(t), id = await f.build()
  f.flags.isolation = 'wrong-release'
  await assert.rejects(f.promote(id), /isolation/)
  assert.equal(f.db().promoted, undefined)
  assert.equal(f.machines.size, 0)
})

test('explicit clone and promotion approvals, rollback by fresh ID test, both pointers pinned', async t => {
  const f = fixture(t), a = await f.build(), b = await f.build()
  let approvals = 0
  const first = await f.promote(a, async text => {
    assert.ok(text.includes(a) && !existsSync(join(f.home, 'operation.lock')))
    await assert.rejects(f.promote(b), /Another operation/)
    if (++approvals === 1) assert.match(text, /billable.*delete the clone/)
    else {
      assert.match(text, /Promote Fabric/)
      assert.equal(f.machines.size, 0)
      assert.equal(f.db().snapshots[1].stage, 'clone-tested')
      assert.ok(!f.db().promoted)
    }
    return true
  })
  assert.equal(approvals, 2)
  assert.equal(first.previousPromoted, null)
  assert.deepEqual(first.promoted, { id: a, recipe: 'fabric', digest: first.imageDigest })
  assert.match(first.imageDigest, /^[a-f0-9]{64}$/)
  const second = await f.promote(b)
  assert.equal(second.imageDigest, first.imageDigest)
  const list = await f.call('list')
  assert.deepEqual(list.snapshots.map(s => s.stage), ['promoted', 'retired'])
  assert.equal(list.snapshots[0].imageDigest, first.imageDigest)
  assert.deepEqual(list.previousPromoted, first.promoted)
  for (const id of [a, b]) await assert.rejects(f.call('delete', id), /pinned/)
  await assert.rejects(f.worker(first.promoted), /current/)
  f.flags.inventory = 'e'.repeat(64)
  await assert.rejects(f.promote(a), /inventory/)
  assert.deepEqual(f.db().promoted, second.promoted)
  delete f.flags.inventory
  const rollback = await f.promote(a)
  assert.deepEqual(rollback.previousPromoted, second.promoted)
  assert.deepEqual(rollback.promoted, first.promoted)
  assert.equal(new Set(f.probes).size, 4)
  assert.equal(new Set(f.creates.map(r => r.key)).size, 6)
})

test('require original managed Fabric save, pinned source, scripts digest and snapshot identity', async t => {
  const f = fixture(t)
  f.flags.unknown = true
  await assert.rejects(f.promote(await f.build()), /pinned GDP/)
  f.flags.unknown = false
  const id = await f.build(), saved = f.snapshots[1]
  for (const target of ['fabric', 'sn_missing']) await assert.rejects(f.promote(target))
  for (const bad of [{ sourceMachineId: 'm_other' }, { status: 'pending' }, { orgId: 'org_other' },
    { name: 'another' }, { sizeLocked: 'true' }, { spec: { vcpus: 8, memMiB: 16384 } }]) {
    f.snapshots[1] = { ...saved, ...bad }
    await assert.rejects(f.promote(id), /snapshot/)
  }
  f.snapshots[1] = saved
  f.snapshots.push(saved)
  await assert.rejects(f.promote(id), /ambiguous/)
  f.snapshots.pop()
  const registry = await openRegistry(f.home, scope), item = registry.db.snapshots[0]
  const original = structuredClone(item)
  for (const bad of [{ digest: '0'.repeat(64) }, { spec: { ...item.spec, packages: ['unapproved@1.0.0'] } },
    { restoreSize: '1x2' }, { checks: {} }, { resolvedDigest: 'f'.repeat(64) }]) {
    Object.assign(item, original, bad)
    registry.save()
    await assert.rejects(f.promote(id), /save receipt|Rebuild/)
  }
  assert.equal(f.creates.length, 2)
})

test('invalid restore, delivery, GDP and clone evidence or cancellation all require cleanup', async t => {
  const f = fixture(t), id = await f.build()
  for (const flags of [
    { machine: { snapshot: {} } }, { get: { spec: { vcpus: 8, memMiB: 8192 } } },
    { machine: { deleteAt: undefined } }, { delivery: { items: ['unexpected'] } }, { get: { runtime: {} } },
    { changed: true }, { verify: { truncated: true } }, { verify: { stdout: 'PIIB_VERIFIED\n' } },
    { probe: { exitCode: 1 } }, { probe: { timedOut: undefined } }, { stale: true }, { extra: true },
    { abort: new AbortController() },
  ]) {
    Object.assign(f.flags, flags)
    let approvals = 0
    await assert.rejects(f.promote(id, async () => ++approvals === 1, flags.abort?.signal))
    assert.equal(approvals, 1)
    assert.equal(f.machines.size, 0)
    assert.equal(f.db().snapshots[0].stage, 'saved')
    assert.ok(!f.db().promoted)
    for (const key of Object.keys(flags)) delete f.flags[key]
  }
})

test('unconfirmed deletion prevents promotion and a retry with a new clone', async t => {
  for (const removal of [{ id: 'm_3', deleted: false }, { deleted: true }, { id: 'm_other', deleted: true }]) {
    const f = fixture(t), id = await f.build()
    f.flags.removal = removal
    await assert.rejects(f.promote(id), /cleanup unconfirmed/)
    assert.equal(f.db().machines[0].role, 'clone')
    await assert.rejects(f.promote(id))
    assert.equal(f.creates.length, 2)
    assert.ok(!f.db().promoted)
  }
})

test('decline, changing scope or provider facts, and registry races cannot move the pointer', async t => {
  for (const phase of [1, 2]) for (const change of ['decline', 'scope', 'snapshot', 'registry']) {
    const f = fixture(t), id = await f.build()
    let n = 0
    await assert.rejects(f.promote(id, async () => {
      if (++n !== phase) return true
      if (change === 'decline') return 'yes'
      if (change === 'scope') f.flags.scope = { ...scope, workspace: 'org_other' }
      if (change === 'snapshot') f.snapshots[0].sizeLocked = false
      if (change === 'registry') (await openRegistry(f.home, scope)).save()
      return true
    }))
    assert.equal(n, phase)
    assert.equal(f.creates.length, phase)
    assert.ok(!f.db().promoted)
    assert.equal(f.db().snapshots[0].stage, phase === 1 ? 'saved' : 'clone-tested')
  }
})

test('job approval and post-approval validation bind the exact current pointer and durable activeJob', async t => {
  const f = fixture(t), { promoted } = await f.promote(await f.build()), jobId = randomUUID()
  assert.ok(!actions.includes('allocateWorker'))
  await assert.rejects(f.worker({ ...promoted, digest: '0'.repeat(64) }), /current/)
  await assert.rejects(f.worker(promoted, { validate: async () => false }), /validation/)
  assert.equal(f.creates.length, 2)
  let approved = false
  const worker = await f.worker(promoted, {
    jobId,
    confirm: async text => {
      assert.match(text, /Fixture preview[\s\S]*120 minutes/)
      const op = f.db().operations[0]
      assert.equal(op.phase, 'approval')
      assert.equal(op.intent.request.entry.activeJob, jobId)
      return approved = true
    },
    validate: async observed => {
      assert.ok(approved)
      assert.deepEqual(observed, scope)
      assert.equal(f.creates.length, 2)
    },
  })
  assert.deepEqual(worker.scope, scope)
  assert.equal(worker.entry.activeJob, jobId)
  assert.equal(worker.entry.role, 'worker')
  assert.deepEqual(f.db().machines, [worker.entry])
  assert.equal(f.db().operations[0].steps[0].subject.activeJob, jobId)
  assert.ok(f.creates.at(-1).args.includes('120m'))
  assert.ok(!JSON.stringify(f.db()).includes('Fixture preview'))
  for (const action of ['pause', 'resume', 'remove']) await assert.rejects(f.call(action, worker.vm.id), /active job/)
  await assert.rejects(f.worker(promoted, { jobId }), /reservation/)
  assert.equal(f.machines.size, 1)
})

test('worker receipt followed by failed checks, or lost create, is never cleaned or retried', async t => {
  const f = fixture(t), { promoted } = await f.promote(await f.build())
  f.flags.machine = { deleteAt: new Date(Date.now() + 3600_000).toISOString() }
  await assert.rejects(f.worker(promoted), /retained/)
  assert.equal(f.db().machines.length, 1)
  const jobId = randomUUID()
  f.flags.lost = true
  await assert.rejects(f.worker(promoted, { jobId }), /reconcile/)
  const op = f.db().operations[0]
  assert.equal(op.phase, 'uncertain')
  assert.equal(op.steps[0].subject.activeJob, jobId)
  await assert.rejects(f.worker(promoted, { jobId }))
  assert.equal(f.machines.size, 2)
})
