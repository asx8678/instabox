import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manage } from '../manager.js'
import { openRegistry, scopeKey } from '../registry.js'
import { digest } from '../storage.js'
import { fake, scope } from './fixtures/resource-crash.mjs'

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'piib-registry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const read = (home) => JSON.parse(readFileSync(join(home, 'registry.json'))).scopes[scopeKey(scope)]
const cloud = (home) => {
  const file = join(home, 'cloud.json')
  return existsSync(file) ? JSON.parse(readFileSync(file)) : { mutations: [] }
}
const yes = async () => true

for (const kind of ['create', 'save', 'remove', 'delete']) for (const boundary of ['before', 'after']) {
  test(`abrupt manager exit ${boundary} ${kind}: preserve request, don't repeat or assume cleanup`, async (t) => {
    const home = temp(t)
    const crashed = spawnSync(process.execPath, [join(import.meta.dirname, 'fixtures/resource-crash.mjs'), home, `${kind}:${boundary}`], {
      timeout: 10000, encoding: 'utf8', env: { PATH: process.env.PATH },
    })
    assert.equal(crashed.status, 17, crashed.stderr)
    assert.ok(!existsSync(join(home, 'operation.lock')))
    const db = read(home), op = db.operations[0], step = op.steps.at(-1)
    assert.equal(op.phase, 'active')
    assert.equal(step.status, 'dispatching')
    assert.equal(step.kind, kind)
    assert.equal(step.requestDigest, digest(JSON.stringify(step.args)))
    if (kind === 'create') {
      assert.equal(step.args[step.args.indexOf('--idempotency-key') + 1], op.intent.request.key)
      assert.deepEqual(step.args, op.intent.request.args)
    }
    const before = cloud(home)
    assert.equal(before.mutations.filter((v) => v === kind).length, boundary === 'before' ? 0 : 1)
    if (kind === 'save') assert.ok(before.vm, 'ambiguous save must retain the builder')
    const opts = { home, run: fake(home), confirm: yes }
    await assert.rejects(manage({ action: 'build', target: 'pi' }, opts), /Another operation/)
    const summary = await manage({ action: 'reconcile', target: op.id }, opts)
    const recoverable = boundary === 'after' && ['create', 'save'].includes(kind)
    assert.equal(summary.phase, recoverable ? 'recovered' : 'active')
    const next = read(home)
    if (kind === 'create') assert.equal(next.machines.length, Number(recoverable))
    if (kind === 'save') assert.equal(next.snapshots.length, Number(recoverable))
    if (kind === 'delete') assert.equal(next.snapshots.length, 1)
    if (kind === 'remove') assert.equal(next.machines.length, 1)
    assert.deepEqual(cloud(home), before)
  })
}

test('legacy migration requires explicit binding and a matching backup, with no cross-scope visibility', async (t) => {
  const home = temp(t), file = join(home, 'registry.json'), backup = file + '.v1.bak'
  const old = { snapshots: [{ id: 'sn_legacy' }], machines: [] }
  writeFileSync(file, JSON.stringify(old))
  await assert.rejects(openRegistry(home, scope, async () => 'yes'), /confirmation/)
  assert.deepEqual(JSON.parse(readFileSync(file)), old)
  writeFileSync(backup, '{}')
  await assert.rejects(openRegistry(home, scope, yes), /conflicting/)
  writeFileSync(backup, JSON.stringify(old))
  assert.deepEqual((await openRegistry(home, scope, yes)).db.snapshots, old.snapshots)
  assert.deepEqual(JSON.parse(readFileSync(backup)), old)
  for (const key of ['endpoint', 'account', 'workspace']) {
    const other = await openRegistry(home, { ...scope, [key]: 'other' })
    assert.deepEqual(other.db.snapshots, [])
    other.save()
  }
  assert.deepEqual(read(home).snapshots, old.snapshots)
})

test('changed scope or registry bytes while confirming cannot reach a provider mutation', async (t) => {
  for (const drift of ['scope', 'registry']) {
    const home = temp(t), run = fake(home)
    const confirm = async () => {
      assert.ok(!existsSync(join(home, 'operation.lock')))
      assert.equal(read(home).operations[0].phase, 'approval')
      if (drift === 'scope') run.scope = async () => ({ ...scope, workspace: 'org_b' })
      else {
        const file = join(home, 'registry.json'), root = JSON.parse(readFileSync(file))
        root.scopes[scopeKey(scope)].operations[0].intent.request.ttl++
        writeFileSync(file, JSON.stringify(root))
      }
      return true
    }
    await assert.rejects(manage({ action: 'build', target: 'pi' }, { home, run, confirm }), /changed/)
    assert.deepEqual(cloud(home).mutations, [])
  }
})

test('a profile pin written while confirming deletion prevents the provider call', async (t) => {
  const home = temp(t), opts = { home, run: fake(home), confirm: yes }
  await manage({ action: 'build', target: 'pi' }, opts)
  const confirm = async () => {
    const profile = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/daily.json')))
    mkdirSync(join(home, 'profiles'))
    writeFileSync(join(home, 'profiles/daily.json'), JSON.stringify({ ...profile, snapshotId: 'sn_test' }))
    return true
  }
  await assert.rejects(manage({ action: 'delete', target: 'sn_test' }, { ...opts, confirm }), /pinned/)
  assert.ok(cloud(home).snap)
})

test('strictly positive restore identity, pins and active machine references', async (t) => {
  const home = temp(t), opts = { home, run: fake(home), confirm: yes }
  const call = (action, target) => manage({ action, target }, opts)
  await call('build', 'pi')
  await assert.rejects(call('launch', 'pi'), /different snapshot/)
  assert.ok(read(home).machines.some((v) => v.id === 'm_test'))
  const r = await openRegistry(home, scope)
  r.db.snapshots[0].pinned = true
  r.db.machines[0].activeJob = 'job1'
  r.save()
  await assert.rejects(call('delete', 'sn_test'), /pinned/)
  for (const action of ['remove', 'pause', 'resume']) await assert.rejects(call(action, 'm_test'), /active job/)
})
