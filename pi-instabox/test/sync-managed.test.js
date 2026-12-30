import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claimJob, openJournal } from '../jobs.js'
import { checkpointRows, chunkSize, envelope, packageResult, request, stage } from '../protocol.js'
import { scopeKey } from '../registry.js'
import { releaseDigest } from '../release.js'
import { checkpoint } from '../remote/checkpoint.mjs'
import { digest, publish } from '../storage.js'
import { managedSource } from '../sync-managed.js'
import { sync } from '../sync.js'
import { packInput } from '../transfer.js'
import { limits, manifestTree } from '../workspace.js'

// Only the provider boundary and Linux process probe are simulated. No real
// machine, user Git checkout, credentials, or persistent registry are used.
async function fixture(t, workspace = true) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'piib-checkpoint-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const target = randomUUID(), scope = { endpoint: 'fixture', account: 'test', workspace: 'org_test' }
  const job = join(home, 'jobs', scopeKey(scope), target), retained = join(job, 'input')
  const vm = join(home, 'vm'), work = join(vm, 'work/repo'), repo = join(home, 'repo')
  mkdirSync(repo); mkdirSync(retained, { recursive: true, mode: 0o700 })
  writeFileSync(join(retained, 'stable'), 'original')
  writeFileSync(join(retained, 'removed'), 'old')
  const initial = await manifestTree(retained), archive = await packInput(retained, initial, join(job, 'input.bin'))
  const profile = { name: 'daily', snapshotId: 'sn_test', imageDigest: digest('image'), profileDigest: digest('profile') }
  const deadline = Date.now() + 300_000, deleteAt = deadline + 2_700_000, release = releaseDigest()
  const entry = { id: 'm_test', tag: 'abcdef1234567890', name: 'test', role: 'worker', source: profile.snapshotId,
    activeJob: target, deleteAt: new Date(deleteAt).toISOString(), ...(workspace && { workspace }) }
  const { input, binding } = envelope({ jobId: target, task: 'fixture', machineId: entry.id, tag: entry.tag,
    ...profile, inputDigest: initial.digest, releaseDigest: release, archive, deadline, workspace })
  const local = { worker: { entry }, preview: { retained, input: initial, profile, repo }, input,
    binding: { binding, times: { workUntil: deadline, deleteAt } }, start: { at: Date.now(), envelopeDigest: binding.envelopeDigest },
    intent: { jobId: target, name: profile.name, taskDigest: input.taskDigest, workspace: input.workspace } }
  for (const [name, value] of Object.entries(local)) publish(join(job, name + '.json'), value)
  publish(join(home, 'registry.json'), { version: 2, scopes: { [scopeKey(scope)]: {
    scope, revision: 1, machines: [entry], snapshots: [], operations: [],
  } } })
  await stage(vm, job, target, binding, release)
  claimJob(vm, binding.envelopeDigest)
  const journal = openJournal(vm, binding.envelopeDigest), rpcId = randomUUID()
  const { sessionId, attempt, epoch } = binding
  journal.record('accepted', { execution: 'running', rpcId, accepted: {
    attempt, epoch, sessionId, rpcId, at: Date.now(), disposition: 'started',
  } })
  if (workspace) journal.record('turn-settled', { execution: 'idle', turn: 1, idleSince: Date.now() })
  const flags = {}, calls = []
  function rpc(fields = {}, alive = () => true) {
    return checkpoint(vm, target, { kind: 'checkpoint', binding, revision: journal.state.revision, page: 0, ...fields }, release, alive)
  }
  async function run(args, opts) {
    if (args[0] === 'get') return { ...entry, metadata: { piib: entry.tag }, snapshot: { id: entry.source },
      orgId: scope.workspace, state: flags.sleep ? 'suspended' : 'running', vault: false, runtime: { ready: true }, autoSuspendAfterSeconds: 600 }
    if (args[0] === 'secrets') return { items: [], secrets: [], envSecrets: [], directSecrets: [] }
    assert.equal(args[0], 'exec'); assert.deepEqual(args.slice(-2), ['request', target])
    const body = JSON.parse(opts.input)
    calls.push(body)
    assert.ok(['checkpoint', 'view', 'chunk'].includes(body.kind))
    const result = body.kind === 'checkpoint' ? checkpoint(vm, target, body, release, () => true) : request(vm, target, body)
    flags.reply?.(body, result)
    return { exitCode: 0, truncated: false, timedOut: false, stderr: '', stdout: JSON.stringify(result) }
  }
  run.scope = async () => scope
  const pull = (options = {}) => managedSource({ home, repo, scope, run, target, previous: null,
    dir: mkdtempSync(join(home, 'review-')), ...options })
  async function seal(state = 'exited') {
    journal.record('settled', { execution: 'settled' })
    publish(join(vm, 'guard.json'), { state, binding, pid: process.pid, deadline, reportedAt: Date.now() })
    await packageResult(vm)
  }
  return { home, repo, run, retained, job, vm, work, target, binding, journal, calls, flags, rpc, pull, seal }
}

test('managed diff → approved merge → undo affects only reviewed local files, never the job, index or HEAD', async t => {
  const { home, repo, run, retained, target, work, calls } = await fixture(t)
  for (const key of ['HOME', 'XDG_CONFIG_HOME']) {
    const original = process.env[key]
    process.env[key] = home
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original })
  }
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture',
    '-c', 'user.email=test@invalid', ...args], { cwd: repo, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' } })
  git('init', '-q', '--template=')
  for (const name of readdirSync(retained)) writeFileSync(join(repo, name), readFileSync(join(retained, name)))
  git('add', '.'); git('commit', '-qm', 'base')
  const stable = join(repo, 'stable'), dirty = join(repo, 'removed'), unrelated = join(repo, 'untracked')
  writeFileSync(dirty, 'staged'); git('add', 'removed')
  writeFileSync(dirty, 'concurrent local edit'); writeFileSync(unrelated, 'private')
  const index = join(repo, '.git/index'), rawIndex = readFileSync(index), head = git('rev-parse', 'HEAD')
  const name = '雪 data.bin', added = join(repo, name), bytes = Buffer.from([0, 0xff, 10, 13])
  writeFileSync(join(work, 'stable'), 'remote change')
  writeFileSync(join(work, name), bytes); chmodSync(join(work, name), 0o755)
  const remote = await manifestTree(work)
  const act = (action, confirm) => sync({ action, target }, { repo, home, run, confirm })
  async function unchanged() {
    assert.deepEqual(readFileSync(index), rawIndex)
    assert.equal(git('rev-parse', 'HEAD'), head)
    assert.equal(readFileSync(dirty, 'utf8'), 'concurrent local edit')
    assert.equal(readFileSync(unrelated, 'utf8'), 'private')
    assert.deepEqual(await manifestTree(work), remote)
  }
  const review = await act('diff')
  assert.deepEqual(review.conflicts, [])
  assert.ok(!review.worktree.startsWith(repo + '/'))
  assert.deepEqual(readFileSync(join(review.worktree, name)), bytes)
  assert.equal(readFileSync(join(review.worktree, 'removed'), 'utf8'), 'concurrent local edit')
  const requests = calls.length
  await assert.rejects(act('merge', () => false), /not confirmed/)
  assert.equal(readFileSync(stable, 'utf8'), 'original'); assert.ok(!existsSync(added))
  await unchanged()
  const approve = action => message => {
    assert.ok(message.includes(action + ' local sync') && message.includes(target))
    assert.ok(message.includes('"stable"') && message.includes(name))
    assert.doesNotMatch(message, /"removed"|"untracked"/)
    return true
  }
  await act('merge', approve('Apply'))
  assert.equal(readFileSync(stable, 'utf8'), 'remote change')
  assert.deepEqual(readFileSync(added), bytes); assert.ok(lstatSync(added).mode & 0o100)
  await unchanged()
  await act('undo', approve('Undo'))
  assert.equal(readFileSync(stable, 'utf8'), 'original'); assert.ok(!existsSync(added))
  assert.equal(calls.length, requests)
  await unchanged()
})

test('automatic collection binds the exact idle revision, deduplicates it and keeps earlier reviews', async t => {
  const { home, repo, run, retained, target, work, calls, journal } = await fixture(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@invalid', ...args],
    { cwd: repo, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
  git('init', '-q', '--template=')
  for (const name of readdirSync(retained)) writeFileSync(join(repo, name), readFileSync(join(retained, name)))
  git('add', '.'); git('commit', '-qm', 'base')
  const attempt = (revision, kind = 'idle') => sync({ action: 'diff', target }, { home, repo, run,
    observation: { kind, revision }, confirm: () => assert.fail('no automatic approval') })
  const rev = journal.state.revision
  await assert.rejects(attempt(rev + 1), /advanced/)
  await assert.rejects(attempt(rev, 'sealed'), /advanced/)
  writeFileSync(join(work, 'stable'), 'first change')
  const first = await attempt(rev)
  const count = calls.length
  assert.equal((await attempt(rev)).skipped, true)
  assert.equal(calls.length, count)
  journal.record('another event')
  writeFileSync(join(work, 'stable'), 'later change')
  assert.equal((await attempt(journal.state.revision)).held, true)
  assert.equal(readFileSync(join(first.worktree, 'stable'), 'utf8'), 'first change')
  assert.equal(readFileSync(join(repo, 'stable'), 'utf8'), 'original')
})

test('idle retrieval uses only unknown bytes across manifests, modes, renames and successive checkpoints', async t => {
  const f = await fixture(t), binary = Buffer.alloc(chunkSize + 9, 0xff)
  rmSync(join(f.work, 'removed'))
  chmodSync(join(f.work, 'stable'), 0o755)
  mkdirSync(join(f.work, 'café files'))
  writeFileSync(join(f.work, 'café files/猫'), binary)
  writeFileSync(join(f.work, 'duplicate'), binary)
  for (let i = 0; i < checkpointRows; i++) writeFileSync(join(f.work, `empty ${i}`), '')
  const receipts = readdirSync(f.job), remoteFiles = readdirSync(f.vm)
  const a = await f.pull()
  assert.equal(a.base, f.retained)
  assert.equal(a.revision, 2)
  assert.equal(a.inputDigest, (await manifestTree(f.retained)).digest)
  assert.equal(a.transferredBytes, binary.length)
  assert.equal(f.calls.filter(body => body.indexes).length, 2)
  assert.ok(f.calls.some(body => body.page === checkpointRows))
  assert.deepEqual(await manifestTree(a.remote), await manifestTree(f.work))
  assert.deepEqual(readFileSync(join(a.remote, 'café files/猫')), binary)
  const previous = { base: a.remote, digest: a.digest }
  writeFileSync(join(f.work, 'stable'), 'next')
  const b = await f.pull({ previous })
  assert.equal(b.base, a.remote); assert.equal(b.inputDigest, a.digest)
  assert.notEqual(a.remote, b.remote); assert.equal(b.transferredBytes, 4)
  assert.equal(readFileSync(join(a.remote, 'stable'), 'utf8'), 'original')
  assert.equal(b.digest, (await manifestTree(f.work)).digest)
  assert.deepEqual(readdirSync(f.job), receipts); assert.deepEqual(readdirSync(f.vm), remoteFiles)
  assert.deepEqual(readdirSync(join(f.vm, 'inbox')), [])
})

test('RPC fences lease, revision, path, liveness, idle and guard on both sides of a read', async t => {
  const f = await fixture(t), { snapshot } = f.rpc()
  for (const fields of [{ binding: { ...f.binding, lease: randomUUID() } }, { revision: 1 }, { path: 'stable' },
    { page: 1 }, { snapshot: digest('stale') }, { indexes: [0], offset: 0 }]) assert.throws(() => f.rpc(fields))
  let probes = 0
  assert.throws(() => f.rpc({ snapshot }, () => ++probes === 1))
  assert.equal(probes, 2)
  assert.throws(() => f.rpc({}, () => {
    f.journal.record('dispatching', { execution: 'dispatching' })
    return true
  }))
  assert.throws(() => f.rpc())
  f.journal.record('waiting', { execution: 'idle', decision: { id: randomUUID() } })
  assert.throws(() => f.rpc())
  await f.seal()
  assert.throws(() => f.rpc())
  assert.deepEqual(readdirSync(join(f.vm, 'inbox')), [])
})

test('link, hardlink, special paths, possible secrets and oversized files are not checkpoint data', async t => {
  const f = await fixture(t), file = join(f.work, 'probe')
  symlinkSync(f.home, file); assert.throws(() => f.rpc()); rmSync(file)
  linkSync(join(f.work, 'stable'), file); assert.throws(() => f.rpc()); rmSync(file)
  writeFileSync(file, 'password=abcdefgh'); assert.throws(() => f.rpc())
  truncateSync(file, limits.bytes + 1); assert.throws(() => f.rpc()); rmSync(file)
  writeFileSync(join(f.work, '.env'), ''); assert.throws(() => f.rpc())
})

test('client refuses sleeping, changed checkout, tampered responses and races even after the last byte', async t => {
  const f = await fixture(t)
  await assert.rejects(f.pull({ repo: f.home }))
  await assert.rejects(f.pull({ previous: { base: f.retained, digest: digest('wrong') } }))
  f.flags.sleep = true; await assert.rejects(f.pull(), /sleeping/); assert.deepEqual(f.calls, [])
  f.flags.sleep = false
  writeFileSync(join(f.work, 'new'), 'remote')
  f.flags.reply = (body, result) => { if (body.indexes) result.data = Buffer.from('forged').toString('base64') }
  await assert.rejects(f.pull())
  f.flags.reply = body => { if (body.indexes) writeFileSync(join(f.work, 'new'), 'edited') }
  await assert.rejects(f.pull())
  f.flags.reply = body => { if (body.indexes) f.journal.record('closing', { execution: 'closing' }) }
  await assert.rejects(f.pull())
  assert.equal(readFileSync(join(f.work, 'new'), 'utf8'), 'edited')
})

test('only a complete guard-sealed, freshly verified archive is eligible', async t => {
  const f = await fixture(t, false)
  assert.throws(() => f.rpc()); await assert.rejects(f.pull())
  writeFileSync(join(f.work, 'stable'), 'final')
  await f.seal()
  f.flags.reply = (body, result) => { if (body.kind === 'chunk') result.digest = digest('wrong') }
  await assert.rejects(f.pull())
  f.flags.reply = null
  const result = await f.pull()
  assert.equal(result.digest, (await manifestTree(f.work)).digest)
  assert.equal(readFileSync(join(result.remote, 'stable'), 'utf8'), 'final')
  assert.ok(!f.calls.some(body => body.kind === 'checkpoint'))
  const partial = await fixture(t, false)
  await partial.seal('expired'); await assert.rejects(partial.pull(), /complete guard-sealed/)
  assert.deepEqual(partial.calls.map(body => body.kind), ['view'])
})
