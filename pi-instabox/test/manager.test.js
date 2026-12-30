import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import extension, { parse } from '../index.js'
import { manage } from '../manager.js'
import { verifiedOutput } from './fixtures/gdp.mjs'
import { scripts, validate, plan } from '../recipes.js'
import { canPublish, canDelete } from '../policy.js'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'piib-sim-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const machines = new Map(),
    snapshots = new Map(),
    calls = []
  const flags = {}
  let next = 0
  async function run(a, opts) {
    calls.push(a)
    assert.equal(existsSync(join(home, 'operation.lock')), false, 'registry lock held over provider call')
    opts.signal?.throwIfAborted()
    const [verb, id] = a,
      val = (k) => a[a.indexOf(k) + 1]
    if (verb === 'templates') return { templates: flags.templates ?? [{ id: 'agent-browser', version: '2026-10-15.4', creatable: true }] }
    if (verb === 'create') {
      const m = {
        id: 'm_' + ++next,
        name: val('--name'),
        state: 'running',
        metadata: { piib: val('--meta').slice(5) },
        orgId: val('--org'),
        runtime: { ready: true }, secrets: [], secretNames: [],
        template: a.includes('--template') ? { id: val('--template').split('@')[0], version: val('--template').split('@')[1] } : undefined,
        snapshot: a.includes('--snapshot') ? { id: val('--snapshot') } : undefined,
        deleteAt: flags.noExpiry ? undefined : new Date(Date.now() + 3600000).toISOString(),
        ...flags.vm,
        vault: Boolean(flags.vault),
      }
      machines.set(m.id, m)
      return m
    }
    if (verb === 'ls') return [...machines.values()]
    const m = machines.get(id)
    if (verb === 'get') return m
    if (verb === 'secrets') return flags.delivery ?? { secrets: [], envSecrets: [], items: [], directSecrets: [] }
    if (verb === 'exec') {
      if (flags.abort) flags.abort.abort()
      if (flags.fail) throw Error('simulated install failure')
      const verify = opts.input.includes('PIIB_VERIFIED')
      return {
        exitCode: 0, truncated: false, timedOut: false,
        stdout: verify ? verifiedOutput(opts.input) : 'PIIB_INSTALLED\n',
        ...(verify ? flags.verify : {}),
      }
    }
    if (verb === 'snapshot') {
      if (id === 'ls') return [...snapshots.values()]
      if (id === 'save') {
        const s = {
          id: 'sn_' + ++next,
          name: val('--name'),
          status: flags.status ?? 'ready',
          sourceMachineId: a[2],
          orgId: machines.get(a[2]).orgId,
        }
        snapshots.set(s.id, s)
        return s
      }
      if (id === 'rm') return { id: a[2], deleted: snapshots.delete(a[2]) }
    }
    if (verb === 'rm') return { id, deleted: !flags.failDelete && machines.delete(id) }
    if (['suspend', 'start', 'resume'].includes(verb)) {
      m.state = verb === 'suspend' ? 'suspended' : 'running'
      return m
    }
    throw Error('unexpected call ' + a.join(' '))
  }
  run.scope = async () => ({ endpoint: 'https://fixture.invalid', account: 'user1', workspace: flags.workspace || 'org_1' })
  const call = async (line, opts = {}) =>
    manage(parse(line), { home, run, confirm: async () => true, ...opts })
  return { call, flags, machines, snapshots, calls, home }
}

test('extension registers command and Fabric-compatible sequential tool with zero network activity', async () => {
  let command, tool
  extension({
    registerTool(t) {
      tool = t
    },
    registerCommand(name, cmd) {
      command = cmd
      assert.equal(name, 'instabox')
    },
  })
  assert.equal(tool.name, 'instabox')
  assert.equal(tool.executionMode, 'sequential')
  assert.equal(typeof command.handler, 'function')
  const result = await tool.execute('1', { action: 'plan', target: 'fabric' }, undefined, undefined, {
    hasUI: false,
  })
  assert.equal(result.details.recipe.fabric, '0.154.4')
  await assert.rejects(
    tool.execute('2', { action: 'build', target: 'pi' }, undefined, undefined, { hasUI: false }),
    /interactive/
  )
})

test('both starter recipes compile to valid Bash without package or network calls', async (t) => {
  const { call, calls } = fixture(t)
  assert.deepEqual((await call('recipes')).recipes, ['pi', 'fabric'])
  for (const name of ['pi', 'fabric']) {
    const { recipe } = await call('plan ' + name)
    const { install, verify } = scripts(recipe)
    assert.equal(spawnSync('bash', ['-n'], { input: install + '\n' + verify }).status, 0)
    assert.equal(install.includes('npm:pi-fabric@'), name === 'fabric')
    assert.equal(install.includes('gdp-wired@'), name === 'fabric')
  }
  assert.equal(calls.length, 0)
})

test('custom recipe is exclusive, pinned and rejects unsafe inputs before create', async (t) => {
  const { call, calls } = fixture(t)
  const r = await call('init lab pi')
  await assert.rejects(call('init lab pi'))
  const spec = JSON.parse(readFileSync(r.edit))
  for (const bad of [
    { node: 'latest' },
    { base: 'macos' },
    { base: 'agent-browser;whoami' },
    { size: '0x2' },
    { script: 'true' },
    { packages: ['foo@latest'] },
    { packages: ['@scope/pkg@1.0.0; exit'] },
    { packages: ['../file@1.0.0'] },
    { packages: ['abc@1.0.0', 'abc@2.0.0'] },
    { pi: '1.0.0 || echo' },
  ])
    assert.throws(() => validate({ ...spec, ...bad }))
  for (const line of [
    'plan ../x',
    'init fabric pi',
    'build bad;id',
    'launch fabric 9999',
    'build pi x',
    'launch pi 1h',
    'remove m_unknown',
    'delete sn_nope',
  ]) {
    await assert.rejects(call(line))
  }
  assert.equal(calls.length, 0)
})

test('declined requests have no cloud side effects, including non-boolean answers', async (t) => {
  const { call, calls } = fixture(t)
  for (const yes of [false, undefined, 'yes']) {
    await assert.rejects(call('build pi', { confirm: async () => yes }), /Cancelled/)
  }
  assert.ok(calls.every(([verb]) => verb === 'templates'))
})

test('resolve the moving base before approval and reject retired, ambiguous or mismatched versions', async (t) => {
  const { flags, call, calls } = fixture(t)
  const row = { id: 'agent-browser', version: '2027.1', creatable: true }
  for (flags.templates of [[], [row, row], [{ ...row, creatable: false }], [{ ...row, version: 'bad' }]])
    await assert.rejects(call('build pi'), /creatable/)
  assert.ok(calls.every(([verb]) => verb === 'templates'))
  flags.templates = [row]
  flags.vm = { template: { id: row.id, version: '2027.2' } }
  await assert.rejects(call('build pi', { confirm: async (text) => {
    assert.ok(text.includes('agent-browser@2027.1'))
    return true
  } }), /approved version/)
  assert.ok(calls.find(([verb]) => verb === 'create').includes('agent-browser@2027.1'))
  assert.ok(!calls.some(([verb]) => verb === 'exec' || verb === 'snapshot'))
})

test('a bare success marker cannot replace GDP control and skill evidence', async (t) => {
  const { flags, call, snapshots, machines, home } = fixture(t)
  flags.verify = { stdout: 'PIIB_VERIFIED\n' }
  await assert.rejects(call('build fabric'), /GDP-wired verification evidence/)
  assert.equal(snapshots.size + machines.size, 0)
  delete flags.verify
  await call('build fabric')
  const [db] = Object.values(JSON.parse(readFileSync(join(home, 'registry.json'))).scopes)
  assert.equal(db.snapshots[0].gdp.broken, 'refuted')
  assert.equal(db.snapshots[0].gdp.skill.source, 'unknown')
  assert.equal(Object.keys(db.snapshots[0].gdp.skill.files).length, 11)
})

test('build, check, launch, suspend, resume, remove, delete', async (t) => {
  const { call, calls, machines, snapshots } = fixture(t)
  const built = await call('build fabric')
  assert.equal(machines.size, 0)
  assert.equal(snapshots.size, 1)
  assert.equal((await call('check fabric')).current, true)
  const worker = await call('launch fabric 25')
  assert.equal(worker.expiryMinutes, 25)
  assert.equal(worker.snapshot, built.snapshot)
  const creates = calls.filter((a) => a[0] === 'create')
  assert.equal(creates.length, 2)
  for (const a of creates) {
    assert.ok(a.includes('--no-vault'))
    assert.equal(a[a.indexOf('--secrets') + 1], 'none')
    assert.ok(a.includes('--delete-after'))
  }
  assert.ok(creates[1].includes('25m'))
  assert.equal((await call('machines')).machines.length, 1)
  assert.equal((await call('pause ' + worker.machine)).state, 'suspended')
  assert.equal((await call('resume ' + worker.machine)).state, 'running')
  machines.get(worker.machine).state = 'stopped'
  await call('resume ' + worker.machine)
  assert.ok(calls.some((c) => c[0] === 'start'))
  await call('remove ' + worker.machine)
  await call('delete ' + built.snapshot)
  assert.equal(machines.size + snapshots.size, 0)
})

test('version history, explicit rollback, size mapping and drift detection', async (t) => {
  const { call, calls } = fixture(t)
  const { edit } = await call('init lab')
  const a = await call('build lab')
  const config = JSON.parse(readFileSync(edit))
  writeFileSync(edit, JSON.stringify({ ...config, size: '8x16', packages: ['@demo/package@1.2.3'] }))
  assert.equal((await call('check lab')).current, false)
  await assert.rejects(call('launch lab'), /No matching/)
  const b = await call('build lab')
  const create = calls.filter((a) => a[0] === 'create').at(-1)
  assert.equal(create[create.indexOf('--mem-mib') + 1], '16384')
  assert.equal((await call('launch lab')).snapshot, b.snapshot)
  assert.equal((await call('launch ' + a.snapshot)).snapshot, a.snapshot)
  assert.deepEqual(
    (await call('list')).snapshots.map((s) => s.status),
    ['current', 'stale']
  )
})

for (const [caseName, overrides] of [
  ['install failure', { fail: true }],
  ['account state', { vault: true }],
  ['unconfirmed expiry', { noExpiry: true }],
  ['expired builder', { vm: { deleteAt: '2001-01-01T00:00:00Z' } }],
  ['no readiness', { vm: { runtime: {} } }],
  ['unknown delivery', { delivery: {} }],
  ['direct secret', { delivery: { secrets: [], envSecrets: [], items: [], directSecrets: ['selected'] } }],
  ['failed command', { verify: { exitCode: 1 } }],
  ['truncated response', { verify: { truncated: true } }],
  ['remote timeout', { verify: { timedOut: true } }],
  ['missing verification marker', { verify: { stdout: 'OK' } }],
  ['signal', { verify: { signal: 'KILL' } }],
])
  test(caseName + ' prevents capture and cleans the builder', async (t) => {
    const { call, flags, machines, snapshots, calls } = fixture(t)
    Object.assign(flags, overrides)
    await assert.rejects(call('build pi'))
    assert.equal(machines.size + snapshots.size, 0)
    assert.equal(
      calls.some((a) => a[0] === 'snapshot'),
      false
    )
  })

test('cancelled builds still use an independent cleanup request', async (t) => {
  const { call, flags, machines } = fixture(t)
  flags.abort = new AbortController()
  await assert.rejects(call('build pi', { signal: flags.abort.signal }))
  assert.equal(machines.size, 0)
})

test('pending snapshot is never registered as ready and user sees recovery name', async (t) => {
  const { call, flags, machines, snapshots } = fixture(t)
  flags.status = 'pending'
  await assert.rejects(call('build fabric'), /Check InstaBox for snapshot piib-/)
  assert.equal((await call('list')).snapshots.length, 0)
  assert.equal(machines.size, 1)
  const [{ id }] = (await call('machines')).unresolved
  assert.equal((await call('reconcile ' + id)).phase, 'uncertain')
  await assert.rejects(call('build fabric'), /Another operation/)
  const [snap] = snapshots.values()
  snap.status = 'ready'
  assert.equal((await call('reconcile ' + id)).phase, 'recovered')
  assert.equal((await call('list')).snapshots[0].id, snap.id)
  assert.equal(machines.size, 1)
  await call('remove ' + snap.sourceMachineId)
})

test('failed removal retains local records and surfaces warning', async (t) => {
  const { call, flags } = fixture(t)
  flags.failDelete = true
  const b = await call('build pi')
  assert.match(b.warning, /cleanup unconfirmed/)
  const id = (await call('machines')).machines[0].id
  await assert.rejects(call('remove ' + id), /did not confirm/)
  flags.failDelete = false
  await call('remove ' + id)
  assert.equal((await call('machines')).machines.length, 0)
})

test('changed identity or absent confirmation blocks deletion', async (t) => {
  const { call, machines, snapshots } = fixture(t)
  const snap = await call('build pi')
  const vm = await call('launch pi')
  await assert.rejects(call('delete ' + snap.snapshot, { confirm: async () => false }), /Cancelled/)
  machines.get(vm.machine).metadata.piib = 'different'
  snapshots.get(snap.snapshot).name = 'changed'
  await assert.rejects(call('remove ' + vm.machine), /identity/)
  await assert.rejects(call('delete ' + snap.snapshot), /identity/)
  assert.equal(machines.size + snapshots.size, 2)
})

test('a durable reservation prevents competing builders while the approval lock is released', async (t) => {
  const { call, home } = fixture(t)
  const first = await call('build pi', {
    confirm: async () => {
      assert.equal(existsSync(join(home, 'operation.lock')), false)
      await assert.rejects(call('build pi'), /Another operation/)
      return true
    },
  })
  assert.ok(first.snapshot)
  assert.equal(existsSync(join(home, 'operation.lock')), false)
  assert.ok(plan(home, 'fabric').digest)
})

test('runtime decisions require exact Boolean inputs', () => {
  for (const [fn, keys] of [
    [canPublish, ['managed', 'clean', 'verified', 'ready']],
    [canDelete, ['owned', 'matches', 'confirmed']],
  ]) {
    const good = Object.fromEntries(keys.map((k) => [k, true]))
    assert.equal(fn(good), true)
    for (const k of keys)
      for (const bad of [false, 1, undefined, 'yes']) assert.equal(fn({ ...good, [k]: bad }), false)
  }
})
