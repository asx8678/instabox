import assert from 'node:assert/strict'
import { test } from 'node:test'
import { networkPolicy, proxyFixture } from './fixtures/proxy.mjs'
import { openRegistry } from '../registry.js'
import { fixture, scope } from './fixtures/cloud.mjs'

const name = 'PIIB_DEEPSEEK', host = 'api.deepseek.com'
const id = 'm_autonomous'

async function setup(t) {
  const f = fixture(t)
  const { promoted } = await f.promote(await f.build())
  const events = [], flags = {}
  const run = async (args, options) => {
    const [cmd, sub] = args
    if (cmd === 'secrets') {
      events.push(sub)
      const { list: { items }, show } = proxyFixture(scope.workspace, { hosts: [flags.host ?? host], version: flags.version ?? 1 })
      if (sub === 'ls') {
        assert.deepEqual(args, ['secrets', 'ls', '--org', scope.workspace, '--json'])
        return { items }
      }
      assert.deepEqual(args, ['secrets', 'show', id, '--json'])
      return show
    }
    if (cmd !== 'create') return f.run(args, options)
    events.push(cmd)
    const arg = key => args[args.indexOf(key) + 1]
    const op = f.db().operations[0]
    assert.deepEqual(op.steps.at(-1).args, args)
    assert.equal(op.intent.request.entry.autonomous, true)
    const i = args.indexOf('--secrets')
    assert.deepEqual(args.slice(i, i + 5), ['--secrets', name, '--no-vault', '--allow-domain', host])
    assert.deepEqual(args.filter(a => /secret|vault|domain|auto-suspend/i.test(a)), ['--secrets', '--no-vault', '--allow-domain'])
    const vm = { id, name: arg('--name'), metadata: { piib: arg('--meta').slice(5) },
      orgId: scope.workspace, state: 'running', runtime: { ready: true }, vault: false, networkPolicy,
      snapshot: { id: promoted.id }, spec: { vcpus: 4, memMiB: 8192 },
      deleteAt: new Date(Date.now() + 120 * 60_000).toISOString() }
    f.machines.set(id, vm)
    return { ...vm, ...flags.created }
  }
  run.scope = f.run.scope
  const allocate = options => f.worker(promoted, { autonomous: true, run,
    confirm: async text => {
      events.push('approve')
      assert.match(text, /PIIB_DEEPSEEK.*api\.deepseek\.com.*No Vault/)
      return true
    }, ...options })
  return { f, allocate, events, flags }
}

test('autonomous reservation pins one proxy before approval and create; never manually resumes', async t => {
  const { f, allocate, events } = await setup(t)
  const { entry } = await allocate()
  assert.deepEqual(events, ['ls', 'approve', 'ls', 'create', 'ls', 'show', 'ls', 'show'])
  assert.equal(entry.autonomous, true)
  for (const action of ['pause', 'remove', 'resume']) await assert.rejects(f.call(action, id), /active job/)
  const { db, save } = await openRegistry(f.home, scope)
  const row = db.machines.find(m => m.id === id)
  assert.equal(row.autonomous, true)
  delete row.activeJob
  save()
  await assert.rejects(f.call('resume', id), /cannot be resumed manually/)
})

test('invalid combinations and proxy drift fail before mutation', async t => {
  const { allocate, flags, events } = await setup(t)
  for (const options of [{ autonomous: 'true' }, { autonomous: null }, { workspace: true },
    { codingKey: 'a'.repeat(64) }, { warm: true }]) {
    await assert.rejects(allocate(options), /Invalid worker reservation/)
  }
  assert.deepEqual(events, [])
  flags.host = 'other.invalid'
  await assert.rejects(allocate(), /autonomous access/)
  assert.deepEqual(events, ['ls'])
  delete flags.host
  await assert.rejects(allocate({ validate: async () => { flags.host = 'other.invalid' } }), /autonomous access/)
  assert.deepEqual(events, ['ls', 'ls', 'approve', 'ls'])
  delete flags.host
  await assert.rejects(allocate({ validate: async () => { flags.version = 2 } }), /version changed/)
  assert.ok(!events.includes('create'))
})

for (const stage of ['created', 'get']) test(`reject ${stage} delivery drift without retry`, async t => {
  const { f, allocate, flags, events } = await setup(t)
  const drift = { directSecrets: [name] }
  if (stage === 'created') flags.created = drift
  else f.flags.get = drift
  await assert.rejects(allocate(), /account delivery.*retained/)
  assert.equal(events.filter(e => e === 'create').length, 1)
  assert.equal(f.db().machines.find(m => m.id === id).autonomous, true)
})
