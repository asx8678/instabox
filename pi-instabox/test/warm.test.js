import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fixture } from './fixtures/cloud.mjs'

async function workspaces(t) {
  const f = fixture(t), snapshot = await f.build()
  const repo = join(f.home, 'first'), other = join(f.home, 'second')
  for (const path of [repo, other]) mkdirSync(path)
  const warm = opt => f.call('warm', snapshot, { repo, ...opt })
  return { f, warm, snapshot, repo, other }
}

test('manual Fabric workspace: scope by project and snapshot; resume, never restart or lengthen', async t => {
  const { f, warm, snapshot, repo, other } = await workspaces(t)
  const first = await warm({ confirm: async text => /10-minute idle pause.*120 minutes/.test(text) })
  assert.equal(first.workspace, 'created')
  const vm = f.machines.get(first.machine)
  assert.equal(vm.autoSuspendAfterSeconds, 600)
  assert.equal(vm.deleteAt, first.deleteAt)
  const again = await warm({ repo: join(repo, '.'), confirm: () => assert.fail('no cloud mutation') })
  assert.deepEqual(again, { ...first, workspace: 'reused' })
  assert.equal(f.creates.length, 2) // builder plus one worker
  assert.ok(!JSON.stringify(f.db()).includes(repo))
  vm.state = 'suspended'
  await assert.rejects(f.call('resume', first.machine), /warm sn_/)
  await assert.rejects(warm({ confirm: async () => false }), /Cancelled/)
  assert.equal(f.flags.resumes, undefined)
  assert.deepEqual(await warm(), { ...first, workspace: 'resumed' })
  assert.equal(f.flags.resumes, 1)
  assert.equal(f.creates.length, 2)
  const second = await warm({ repo: other })
  assert.notEqual(first.machine, second.machine)
  assert.equal((await warm()).machine, first.machine)
  assert.notEqual((await f.call('warm', await f.build(), { repo })).machine, first.machine)
  assert.equal(first.snapshot, snapshot)
  assert.equal((await f.call('remove', first.machine)).removed, first.machine)
})

test('manual reuse refuses stopped, changed, unclean and ambiguous machines instead of silently provisioning', async t => {
  const { f, warm } = await workspaces(t)
  const first = await warm()
  for (const change of [{ state: 'stopped' }, { snapshot: { id: 'sn_wrong' } }, { vault: true },
    { autoSuspendAfterSeconds: 1800 }, { deleteAt: new Date(Date.now() + 1000).toISOString() }]) {
    f.flags.get = change
    await assert.rejects(warm(), /workspace|Workspace/)
  }
  delete f.flags.get
  f.machines.get(first.machine).state = 'paused'
  f.flags.lostResume = true
  await assert.rejects(warm(), /reconcile op_/)
  await assert.rejects(warm(), /reconcile op_/)
  assert.equal((await f.call('reconcile', f.db().operations[0].id)).phase, 'recovered')
  assert.equal((await warm()).machine, first.machine)
  assert.equal(f.flags.resumes, 1)
  assert.equal(f.creates.length, 2)
})

test('failed initial expiry verification cannot be bypassed through reuse', async t => {
  const { f, warm } = await workspaces(t)
  f.flags.machine = { deleteAt: new Date(Date.now() + 4 * 3600_000).toISOString() }
  await assert.rejects(warm(), /expiry/)
  await assert.rejects(warm(), /not verified/)
  assert.equal(f.creates.length, 2)
})

test('manual time limit never slides; only a new approval allows a new VM after expiry', async t => {
  const { f, warm } = await workspaces(t)
  const first = await warm()
  const expiry = Date.parse(first.deleteAt)
  const clock = t.mock.method(Date, 'now', () => expiry - 60_000)
  await assert.rejects(warm(), /expiry/)
  clock.mock.mockImplementation(() => expiry)
  await assert.rejects(warm({ confirm: async () => false }), /Cancelled/)
  assert.equal(f.creates.length, 2)
  const fresh = await warm()
  assert.equal(fresh.workspace, 'created')
  assert.notEqual(fresh.machine, first.machine)
})
