import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadProfile, previewProfile, validateProfile } from '../profiles.js'

function profile() {
  return {
    version: 1, name: 'daily', revision: 7, recipe: 'fabric', snapshotId: 'sn_123Ab', imageDigest: 'ab'.repeat(32),
    roles: {
      main: { model: 'alpha/main-v1.2', limit: 1 },
      implementer: { model: 'alpha/code-v2', limit: 1 },
      worker: { limit: 0 },
      verifier: { model: 'beta/review-v3', limit: 1 },
    },
    providerLimits: { alpha: { totalJobs: null }, beta: { totalJobs: null } },
    maxChildren: 2, fallback: 'none', verification: 'independent',
    lifetimeMinutes: 120, retrievalMinutes: 30, repairPasses: 0,
  }
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'piib-profile-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'profiles'), file = join(dir, 'daily.json')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(file, JSON.stringify(profile(), null, 2), { mode: 0o600 })
  return { home, dir, file, load: () => loadProfile(home, 'daily') }
}

test('validation makes a deep immutable copy and hashes a stable, revision-bound representation', () => {
  const reversed = (obj) => Object.fromEntries(Object.entries(obj).reverse())
  const raw = reversed(profile())
  raw.roles = reversed(raw.roles)
  raw.roles.main = reversed(raw.roles.main)
  raw.providerLimits = reversed(raw.providerLimits)
  const p = validateProfile(raw)
  raw.roles.main.model = 'alpha/new'
  raw.providerLimits.alpha.totalJobs = 1
  assert.deepEqual(p, profile())
  assert.throws(() => { p.revision++ }, TypeError)
  assert.throws(() => { p.roles.main.limit = 2 }, TypeError)
  assert.throws(() => { p.providerLimits.alpha.totalJobs = 1 }, TypeError)
  const expected = createHash('sha256').update(JSON.stringify(profile())).digest('hex')
  assert.equal(previewProfile(p).profileDigest, expected)
  for (const change of [{ revision: 8 }, { snapshotId: 'sn_2' }, { imageDigest: 'f'.repeat(64) }])
    assert.notEqual(previewProfile({ ...p, ...change }).profileDigest, expected)
  assert.throws(() => previewProfile(raw))
})

test('strict v1 profile, pins and fixed pilot policy; no defaults, coercions or extensions', () => {
  const p = profile()
  for (const key of Object.keys(p)) {
    const incomplete = { ...p }
    delete incomplete[key]
    assert.throws(() => validateProfile(incomplete), key)
  }
  const bad = {
    version: [0, '1', 2], name: ['', 'Daily', '1run', 'a'.repeat(25), 'a_b', 'bad/path', ['daily']],
    revision: [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, '1', true],
    recipe: ['pi', '../fabric', 'Fabric'],
    snapshotId: ['sn_', 'sn_ID', 'sn_APPROVED', 'latest', 'sn_../1', 'sn_' + 'a'.repeat(121), ['sn_1']],
    imageDigest: ['RESOLVED_DIGEST', '0'.repeat(63), 'A'.repeat(64), 'x'.repeat(64), [p.imageDigest]],
    maxChildren: [1, 3, '2'], fallback: [null, 'local'], verification: [false, 'self'],
    lifetimeMinutes: ['120', 121], retrievalMinutes: [29, 31], repairPasses: [false, 1, -0],
    roles: [null, []], providerLimits: [[], null],
  }
  for (const [key, values] of Object.entries(bad)) for (const value of values)
    assert.throws(() => validateProfile({ ...p, [key]: value }), key)
  for (const value of [null, [], {}, new Proxy(p, {}), Object.create(p),
    { ...p, apiKey: 'private' }, { ...p, [Symbol()]: 'hidden' },
    Object.defineProperty({ ...p }, 'headers', { value: {} }),
    JSON.parse(JSON.stringify(p).replace('{', '{"__proto__":{},'))])
    assert.throws(() => validateProfile(value))
  let invoked = false
  Object.defineProperty(p.roles.main, 'model', { get() { invoked = true } })
  assert.throws(() => validateProfile(p))
  assert.equal(invoked, false)
})

test('role set, assignment limits and independent verifier are mandatory; no disabled models', () => {
  const p = profile()
  const check = (roles) => assert.throws(() => validateProfile({ ...p, roles }))
  for (const [role, entry] of Object.entries(p.roles)) {
    const missing = { ...p.roles }
    delete missing[role]
    check(missing)
    for (const limit of [null, '1', true, 2, 1 - entry.limit]) check({ ...p.roles, [role]: { ...entry, limit } })
    for (const key of ['agentFile', 'headers', 'baseUrl', 'secret', 'modelMatch'])
      check({ ...p.roles, [role]: { ...entry, [key]: 'private' } })
  }
  check({ ...p.roles, helper: { limit: 0 } })
  check({ ...p.roles, main: { limit: 1 } })
  check({ ...p.roles, worker: { limit: 0, model: undefined } })
  check({ ...p.roles, worker: { limit: 0, model: 'alpha/spare' } })
  for (const role of ['main', 'implementer']) {
    const same = profile()
    same.roles.verifier.model = same.roles[role].model
    delete same.providerLimits.beta
    assert.throws(() => validateProfile(same), /distinct/)
  }
  p.roles.implementer.model = p.roles.main.model
  assert.deepEqual(validateProfile(p), p)
})

test('reject aliases, placeholders, secrets, URLs and paths instead of interpreting or echoing them', () => {
  for (const model of [
    undefined, null, ['alpha/id'], 'alpha', '/v2', 'alpha/', 'alpha/*', 'alpha/latest', 'alpha/v1-latest',
    'alpha/MAIN_ID', 'PROVIDER/MAIN_ID', 'OTHER_PROVIDER/REVIEW_ID', 'alpha/<id>', 'alpha/${MODEL}',
    'alpha/../route', 'alpha/..', 'alpha/foo.json', 'alpha/dir/foo', 'alpha/x\\y', 'alpha/http://private',
    'https://private/id', 'alpha/x?private', 'alpha/x#private', 'alpha/sk-private', 'alpha/API_KEY',
    'alpha/x;y', 'alpha/v2:high', 'alpha/v2\n', ' alpha/v2', 'alpha/' + 'x'.repeat(129),
  ]) {
    const p = profile()
    p.roles.main.model = model
    assert.throws(() => validateProfile(p), (err) => /provider\/id/.test(err.message) && !/private/.test(err.message))
  }
})

test('limits cover only and every selected provider; no unsupported caps or access settings', () => {
  const p = profile(), { alpha, beta } = p.providerLimits
  const reject = (providerLimits) => assert.throws(() => validateProfile({ ...p, providerLimits }))
  for (const limits of [{}, { alpha }, { beta }, { alpha, beta, spare: alpha }]) reject(limits)
  for (const entry of [null, {}, { ...alpha, maxSpend: 2 }, { ...alpha, apiKey: 'private' }])
    reject({ alpha: entry, beta })
  for (const totalJobs of [undefined, 'null', 0, -1, 1, true]) reject({ alpha: { totalJobs }, beta })
})

test('offline preview is serializable, exact, dry-run only and does not trust local availability', () => {
  const p = profile()
  const out = previewProfile(p)
  assert.deepEqual(out, JSON.parse(JSON.stringify(out)))
  for (const [key, value] of Object.entries(p)) assert.deepEqual(out[key], value)
  assert.equal(out.dryRun, true)
  assert.equal(out.modelMatch, 'exact')
  assert.deepEqual(out.routing, {
    agents: {
      runner: 'pi-durable', transport: 'process', sharedDaemon: { mode: 'off' },
      maxConcurrent: 2, maxDepth: 1, recursive: false, childQuestions: 'route',
    },
    approvals: { policyHooks: true }, mesh: { enabled: true },
  })
  assert.equal(out.blockers.length, 3)
  const localModels = Object.values(p.roles).map((role) => role.model).filter(Boolean)
  assert.deepEqual(previewProfile(p, { localModels, available: localModels, approved: true }), out)
})

test('connected profile example is offline only and does not clear direct worker access blockers', () => {
  const source = JSON.parse(readFileSync(new URL('fixtures/connected.json', import.meta.url)))
  const out = previewProfile(source)
  assert.equal(out.connectedPilot.command, '/instabox code connected')
  assert.equal(out.connectedPilot.maxModelCalls, 3)
  assert.equal(out.connectedPilot.workerCredentials, false)
  assert.equal(out.connectedPilot.maxFiles, 128)
  assert.equal(out.connectedPilot.maxBundleBytes, 131072)
  assert.equal(out.autonomousPilot, undefined)
  assert.equal(out.blockers.length, 3)
  source.roles.verifier.model = 'openai-codex/not-approved'
  assert.equal(previewProfile(source).connectedPilot, undefined)
})

test('autonomous profile exposes only the fixed proxy path, without claiming live access', () => {
  const profile = JSON.parse(readFileSync(new URL('fixtures/autonomous.json', import.meta.url)))
  const out = previewProfile(profile)
  assert.equal(out.autonomousPilot.command, '/instabox code autonomous --autonomous')
  assert.equal(out.autonomousPilot.warm, false)
  assert.equal(out.connectedPilot, undefined)
  assert.equal(out.blockers.length, 3)
})

test('trusted evidence must match the exact promotion, remote pairs and provider-side restrictions', () => {
  const p = profile()
  const promoted = { id: p.snapshotId, recipe: p.recipe, digest: p.imageDigest }
  const pairs = ['alpha/main-v1.2', 'alpha/code-v2', 'beta/review-v3']
  const facts = { promoted, remoteModels: [...pairs, 'private/unselected'], restrictedModels: pairs }
  const preview = (changes) => previewProfile(p, { ...facts, ...changes, config: 'private' })
  const baseline = previewProfile(p)
  assert.deepEqual(preview(), { ...baseline, blockers: [] })
  assert.deepEqual(previewProfile(p, Object.create(facts)), baseline)
  const [snapshot, remote, access] = baseline.blockers
  for (const change of [{ id: 'sn_newer' }, { digest: '0'.repeat(64) }, { recipe: 'pi' }, { status: 'saved' }])
    assert.deepEqual(preview({ promoted: { ...promoted, ...change } }).blockers, [snapshot])
  for (const wrong of [true, null, pairs.join(','), pairs.slice(1), [...pairs.slice(0, 2), 'alpha/review-v3']]) {
    assert.deepEqual(preview({ remoteModels: wrong }).blockers, [remote])
    assert.deepEqual(preview({ restrictedModels: wrong }).blockers, [access])
  }
  assert.deepEqual(preview({ restrictedModels: ['alpha', 'beta'] }).blockers, [access])
  assert.deepEqual(preview({ restrictedModels: [...pairs, 'private/extra'] }), { ...baseline, blockers: [access] })
  assert.equal(preview().approved, undefined)
})

test('loadProfile reads a bounded, unambiguous private-home file with an exact name', (t) => {
  const { home, file, load } = fixture(t)
  const p = load()
  assert.deepEqual(p, profile())
  assert.ok(Object.isFrozen(p.roles.worker))
  for (const name of ['../daily', 'daily.json', '/daily', 'DAILY', 'daily\0', '', 'missing'])
    assert.throws(() => loadProfile(home, name), (err) => !err.message.includes(home))
  const json = JSON.stringify(p)
  for (const bad of [
    '', '{"token":"private"', Buffer.from([0xff]), json.padEnd(16_385), json.replace('daily', 'another'),
    json.replace('"limit":0', '"limit":1e-999'), json.replace('"revision":7', '"revision":7.0000000000000001'),
    json.replace('{', '{"revision":3,'), json.replace('"limit":1', '"\\u006cimit":0,"limit":1'),
  ]) {
    writeFileSync(file, bad)
    assert.throws(load, (err) => !err.message.includes(home) && !err.message.includes('private'))
  }
})

test('reject symlinks, hard links, directories and writable-by-others inputs', (t) => {
  const { home, dir, file, load } = fixture(t)
  for (const path of [home, dir, file]) {
    chmodSync(path, 0o777)
    assert.throws(load)
    chmodSync(path, path === file ? 0o600 : 0o700)
  }
  const alias = join(home, 'alias')
  symlinkSync(home, alias)
  assert.throws(() => loadProfile(alias, 'daily'))
  unlinkSync(alias)
  renameSync(dir, alias)
  symlinkSync(alias, dir)
  assert.throws(load)
  unlinkSync(dir)
  renameSync(alias, dir)
  linkSync(file, alias)
  assert.throws(load)
  unlinkSync(file)
  symlinkSync(alias, file)
  assert.throws(load)
  unlinkSync(file)
  mkdirSync(file)
  assert.throws(load)
})
