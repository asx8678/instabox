import assert from 'node:assert/strict'
import test from 'node:test'
import { autonomousDelivery, preflightAutonomous } from '../autonomous-access.js'
import { cleanDelivery } from '../provider.js'
import { networkPolicy, proxyFixture } from './fixtures/proxy.mjs'

const scope = { workspace: 'org_fixture' }
const vm = { id: 'm_fixture', orgId: scope.workspace, vault: false, networkPolicy }
const { item, list, show } = proxyFixture(scope.workspace)
const { name } = item, host = item.hosts[0]
const lsArgs = ['secrets', 'ls', '--org', scope.workspace, '--json']
const showArgs = ['secrets', 'show', vm.id, '--json']
const fixture = (metadata = list, delivery = show) => async args => args[1] === 'ls' ? metadata : delivery
const pin = await preflightAutonomous(fixture(), scope)
const admit = (machine = vm, delivery = show, metadata = list) => autonomousDelivery(fixture(metadata, delivery), scope, machine, pin)

test('scoped SecretList and MachineSecrets validate the exact selected proxy, not unrelated org entries', async () => {
  const calls = []
  const cli = async args => { calls.push(args); return fixture()(args) }
  assert.match(pin, /^[0-9a-f]{64}$/)
  assert.equal(await autonomousDelivery(cli, scope, vm, pin), true)
  assert.deepEqual(calls, [lsArgs, showArgs])
  assert.equal(await admit(vm, show, { items: [{ ...item, name: 'OTHER' }, item] }), true)
  assert.equal(await admit({ ...vm, secrets: [name], secretNames: [name] }), true)
  assert.equal(await cleanDelivery(cli, scope, vm), false)
  assert.equal(await autonomousDelivery(cli, scope, vm), false)
})

test('reject ambiguous, direct, value-bearing and non-exact host metadata', async () => {
  const invalid = [null, [], {}, { items: [] }, { items: [item, item] }, { items: [item, { name: 'other' }, item] },
    { ...list, orgId: 'other' }, { ...list, error: 'sensitive-marker' }, { ...list, next: 'page' }, ...[
      { name: 'other' }, { delivery: 'env' }, { delivery: undefined }, { orgId: 'other' }, { size: 0 },
      { value: 'sensitive-marker' }, { direct: false }, { version: -1 }, { id: '' },
      ...[null, [], host, ['*'], ['*.deepseek.com'], [host, host], [host, 'other'],
        ['https://' + host], [host + '.other'], [host + ':443']].map(hosts => ({ hosts })),
    ].map(change => ({ items: [{ ...item, ...change }] }))]
  for (const metadata of invalid) {
    await assert.rejects(preflightAutonomous(fixture(metadata), scope), error => {
      assert.match(error.message, /PIIB_DEEPSEEK.*proxy.*api\.deepseek\.com/)
      assert.doesNotMatch(error.message, /sensitive-marker/)
      return true
    })
    assert.equal(await admit(vm, show, metadata), false)
    if (metadata?.items !== list.items) assert.equal(await admit(vm, { ...show, items: metadata?.items }), false)
  }
})

test('deny missing evidence, stale proxy or guest installation and alternate delivery channels', async () => {
  for (const change of [
    { secrets: [] }, { secrets: [name, 'other'] }, { secretNames: ['other'] }, { vault: true },
    { envSecrets: [name] }, { directSecrets: [name] }, { directSecretRefs: [name] }, { envNames: ['OTHER'] },
    { proxyActive: false }, { orgId: 'other' }, { error: 'sensitive-marker' }, { secretValue: 'sensitive-marker' },
  ]) {
    assert.equal(await admit({ ...vm, ...change }), false)
    assert.equal(await admit(vm, { ...show, ...change }), false)
  }
  for (const key of Object.keys(show)) {
    const incomplete = { ...show }
    delete incomplete[key]
    assert.equal(await admit(vm, incomplete), false)
  }
  for (const change of [{ version: 0 }, { value: 'sensitive-marker' }, { secrets: 'all' },
    ...[{ state: 'expired' }, { appliedRevision: 1 }, { expiresAt: new Date(0).toISOString() }]
      .map(p => ({ proxy: { ...show.proxy, ...p } })),
    ...[{ error: 'incomplete' }, { state: 'pending' }, { appliedRevision: 1 }, { items: [] },
      ...[{ env: name }, { version: 3 }, { id: 'other' }, { delivery: 'env' }]
        .map(m => ({ items: [{ ...show.guest.items[0], ...m }] }))].map(g => ({ guest: { ...show.guest, ...g } }))])
    assert.equal(await admit(vm, { ...show, ...change }), false)
  for (const change of [{ vault: undefined }, { id: '--help' }, { orgId: undefined }, { networkPolicy: undefined },
    ...[{ outbound: 'open' }, { allowDomains: ['*'] }, { allowDomains: [host, 'other'] }, { allowCidrs: ['0.0.0.0/0'] }]
      .map(p => ({ networkPolicy: { ...networkPolicy, ...p } }))]) assert.equal(await admit({ ...vm, ...change }), false)
  const rotated = proxyFixture(scope.workspace, { version: 2 })
  assert.equal(await admit(vm, rotated.show, rotated.list), false)
})

test('provider errors are sanitized and not retried', async () => {
  const calls = []
  const fail = async args => { calls.push(args); throw Error('sensitive-marker') }
  await assert.rejects(preflightAutonomous(fail, scope), error => !String(error).includes('sensitive-marker') && !error.cause)
  assert.equal(await autonomousDelivery(fail, scope, vm, pin), false)
  assert.equal(await autonomousDelivery(args => args[1] === 'ls' ? list : fail(args), scope, vm, pin), false)
  assert.deepEqual(calls, [lsArgs, lsArgs, showArgs])
})
