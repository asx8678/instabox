import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { sync } from '../sync.js'
import { withSyncState } from '../sync-state.js'
import { digest, publish } from '../storage.js'
import { fixture, scope } from './fixtures/cloud.mjs'
import { runSyncFixture } from './fixtures/sync-wire.mjs'

const yes = async () => true
const base = 'alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot\n'
const read = (root, file = 'story') => readFileSync(join(root, file), 'utf8')
const put = (root, bytes, file = 'story') => writeFileSync(join(root, file), bytes)
const offline = () => assert.fail('Local review commands must work without a provider')
offline.scope = offline

// Only cloud provisioning and exec transport are fakes. The actual guest
// program, deltas, snapshots, Git worktree, and apply/undo journal run here.
async function setup(t) {
  const f = fixture(t), home = realpathSync(f.home), repo = join(home, 'project'), vm = join(home, 'vm')
  mkdirSync(repo); mkdirSync(vm)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@invalid', ...args], {
    cwd: repo, env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  git('init', '-q')
  put(repo, 'committed\n'); put(repo, 'leave me', 'extra'); put(repo, 'obsolete', 'old')
  put(repo, 'echo safe\n', 'script'); put(repo, 'ignored\n', '.gitignore')
  git('add', '.'); git('commit', '-qm', 'base')
  put(repo, 'staged only\n'); git('add', 'story')
  put(repo, base); put(repo, 'local only', 'scratch'); put(repo, 'never uploaded', 'ignored')
  const index = () => readFileSync(join(repo, '.git/index'))
  const target = (await f.call('warm', await f.build(), { repo })).machine
  let requests = 0, lost = false
  async function run(args, opts) {
    if (args[0] !== 'exec') return f.run(args, opts)
    requests++
    assert.equal(args[1], target)
    const out = await runSyncFixture(args, opts, vm)
    if (lost) { lost = false; throw Error('Lost transfer acknowledgement') }
    return out
  }
  run.scope = f.run.scope
  const invoke = (action, opts = {}, args = {}) => sync({ action, target, ...args }, {
    home, repo, run: ['sync', 'diff'].includes(action) ? run : offline, confirm: yes, ...opts,
  })
  const remote = result => join(vm, 'piib-sync', basename(result.remote))
  const stateFile = join(home, 'sync', digest(repo), target, 'state.json')
  const state = () => JSON.parse(readFileSync(stateFile))
  const resolve = (number, choice) => invoke('resolve', {}, { number, choice })
  return { f, repo, home, target, invoke, resolve, remote, index, state, stateFile,
    get requests() { return requests }, lose() { lost = true } }
}

test('sync uses actual working bytes, merges disjoint lines, sends only new blobs, and preserves the user index', async t => {
  const p = await setup(t), index = p.index(), { repo, invoke } = p
  const first = await invoke('sync', { confirm: async msg => {
    assert.match(msg, /tracked working files/); assert.match(msg, /story/); assert.doesNotMatch(msg, /scratch/)
    return true
  } })
  const vm = p.remote(first)
  assert.equal(read(vm), base)
  for (const name of ['.git', 'ignored', 'scratch']) assert.equal(existsSync(join(vm, name)), false)
  const remote = base.replace('foxtrot', '東京'), local = base.replace('alpha', 'edited locally')
  put(vm, remote); put(repo, local); put(vm, Buffer.from([0, 9, 255]), 'new file.bin')
  chmodSync(join(vm, 'script'), 0o755); unlinkSync(join(vm, 'old'))
  const stage = await invoke('diff')
  assert.equal(stage.transferredBytes, Buffer.byteLength(remote) + 3)
  assert.deepEqual(stage.conflicts, [])
  assert.equal(read(repo), local); assert.equal(read(vm), remote)
  const merged = local.replace('foxtrot', '東京')
  assert.equal(read(stage.worktree), merged)
  assert.match(read(stage.worktree, '.git'), /^gitdir: /)
  assert.ok(!stage.worktree.startsWith(repo + '/'))
  assert.match(readFileSync(stage.patch, 'utf8'), /GIT binary patch/)
  assert.deepEqual(p.index(), index)
  await invoke('merge')
  assert.equal(read(repo), merged); assert.equal(read(vm), remote)
  assert.equal(existsSync(join(repo, 'old')), false)
  assert.ok(statSync(join(repo, 'script')).mode & 0o100)
  assert.deepEqual(readFileSync(join(repo, 'new file.bin')), Buffer.from([0, 9, 255]))
  const second = await invoke('sync')
  assert.notEqual(second.remote, first.remote)
  assert.equal(second.transferredBytes, Buffer.byteLength(merged))
  assert.equal(read(p.remote(second)), merged)
  assert.equal(read(vm), remote, 'the previous generation is not overwritten')
  assert.equal((await invoke('sync')).transferredBytes, 0)
  assert.deepEqual(p.index(), index)
  put(repo, 'keep unrelated changes', 'extra')
  const calls = p.requests
  await invoke('undo')
  assert.equal(p.requests, calls)
  assert.equal(read(repo), local); assert.equal(read(repo, 'extra'), 'keep unrelated changes')
  assert.equal(read(repo, 'old'), 'obsolete'); assert.equal(existsSync(join(repo, 'new file.bin')), false)
  assert.equal(statSync(join(repo, 'script')).mode & 0o100, 0)
  assert.equal(p.state().head.id, basename(second.remote))
  assert.deepEqual(p.index(), index)
  await assert.rejects(invoke('undo'), /No local/)
})

test('review is durable across commands, explicit conflict choices never edit the checkout until approved', async t => {
  const p = await setup(t), { repo, invoke, resolve } = p
  const vm = p.remote(await invoke('sync'))
  put(vm, 'remote\n'); put(repo, 'local\n'); put(vm, 'from cloud', 'extra'); put(repo, 'local edit', 'extra')
  const initial = await invoke('sync')
  assert.deepEqual(initial.conflicts.map(c => c.path), ['extra', 'story'])
  assert.equal((await invoke('conflicts')).worktree, initial.worktree)
  await assert.rejects(invoke('merge'), /Unresolved/)
  await resolve(1, 'local')
  const pending = await invoke('sync')
  assert.equal(pending.worktree, initial.worktree)
  assert.deepEqual(pending.conflicts.map(c => c.number), [2])
  await assert.rejects(resolve(2, 'edited'), /manual edit|marker/)
  put(initial.worktree, 'manual resolution\n')
  await resolve(2, 'edited')
  assert.equal(read(repo), 'local\n')
  await assert.rejects(invoke('merge', { confirm: async () => 'true' }), /not confirmed/)
  assert.equal(read(repo), 'local\n')
  await invoke('merge')
  assert.equal(read(repo), 'manual resolution\n'); assert.equal(read(repo, 'extra'), 'local edit')
  await invoke('undo')
  assert.equal(read(repo), 'local\n')
  assert.equal((await invoke('diff')).conflicts.length, 2)
  await resolve(1, 'remote'); await resolve(2, 'remote'); await invoke('merge')
  assert.equal(read(repo), 'remote\n'); assert.equal(read(repo, 'extra'), 'from cloud')
  put(repo, 'later changes')
  await assert.rejects(invoke('undo'))
  assert.equal(read(repo), 'later changes'); assert.equal(read(repo, 'extra'), 'from cloud')
})

test('stale local checkout, tampered remote, and disagreement during approval never authorize apply', async t => {
  const p = await setup(t), { repo, invoke } = p
  const vm = p.remote(await invoke('sync'))
  put(vm, 'only remote')
  await invoke('diff')
  await assert.rejects(invoke('merge', { confirm: async () => { put(repo, 'raced'); return true } }))
  assert.equal(read(repo), 'raced')
  await assert.rejects(invoke('diff', { confirm: async () => false }), /Kept previous/)
  assert.equal((await invoke('diff')).conflicts.length, 1)
  await p.resolve(1, 'remote')
  await assert.rejects(invoke('merge', { confirm: async () => { put(p.state().review.head.base, 'unexpected'); return true } }), /changed/)
  assert.equal(read(repo), 'raced')
  assert.equal(p.state().pending, null)
})

test('initial publication needs approval, a fresh capture, and a matching project and provider', async t => {
  const p = await setup(t), { invoke, repo } = p
  await assert.rejects(invoke('diff'), /initial upload/)
  await assert.rejects(invoke('sync', { confirm: async () => false }), /declined/)
  assert.deepEqual(fs.readdirSync(join(p.home, 'sync', digest(repo), p.target)), [])
  await assert.rejects(invoke('sync', { confirm: async () => { put(repo, 'changed'); return true } }), /changed/)
  await assert.rejects(invoke('sync', { confirm: async () => { p.f.flags.delivery = { items: ['changed'] }; return true } }), /not confirmed|access/)
  delete p.f.flags.delivery
  assert.equal(p.requests, 0)
  const initial = await invoke('sync')
  p.f.flags.scope = { ...scope, account: 'other' }
  await assert.rejects(invoke('diff'), /scope/)
  delete p.f.flags.scope
  p.f.machines.get(p.target).state = 'suspended'
  await assert.rejects(invoke('sync'), /warm sn_/)
  assert.equal(p.state().head.id, basename(initial.remote))
})

test('exclusive sync, no adoption after lost acknowledgement, no upload over a changing remote', async t => {
  const p = await setup(t), { repo, invoke } = p
  p.lose()
  await assert.rejects(invoke('sync'), /not confirmed/)
  assert.ok(!existsSync(p.stateFile))
  const first = await invoke('sync', { confirm: async () => {
    await assert.rejects(invoke('sync'), /Another sync/)
    return true
  } })
  const vm = p.remote(first)
  put(repo, 'local after transfer')
  await assert.rejects(invoke('sync', { confirm: async () => { put(vm, 'remote drift'); return true } }), /not confirmed/)
  assert.equal(read(vm), 'remote drift')
  assert.equal(p.state().head.id, basename(first.remote))
  assert.equal((await invoke('sync')).conflicts.length, 1)
})

test('colliding remote additions never overwrite untracked or ignored local files', async t => {
  const p = await setup(t), vm = p.remote(await p.invoke('sync'))
  for (const path of ['scratch', 'ignored']) {
    const before = read(p.repo, path)
    put(vm, 'do not adopt', path)
    await assert.rejects(p.invoke('diff'), /collides/)
    assert.equal(read(p.repo, path), before)
    unlinkSync(join(vm, path))
  }
})

test('warm preparation watches once outside the lock and only collects its exact directory', async t => {
  const p = await setup(t)
  const first = await p.invoke('sync', { prepareWarm: true, confirm: async text => {
    assert.match(text, /Watch this directory/); return true
  } })
  assert.equal(first.watchApproved, true)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const vm = p.remote(first), pending = first.watch(controller.signal)
  await assert.rejects(p.invoke('conflicts'), /No pending review/)
  put(vm, 'changed in remote Pi')
  const note = await pending
  assert.equal(note.generation, basename(first.remote))
  const never = () => assert.fail('automatic return must not ask for write authority')
  await assert.rejects(p.invoke('merge', { observation: note, confirm: never }), /only stage/)
  const review = await p.invoke('diff', { observation: note, confirm: never })
  assert.equal(read(review.worktree), 'changed in remote Pi'); assert.equal(read(p.repo), base)
  put(review.worktree, 'in-progress manual edit')
  put(vm, 'newer')
  const held = await p.invoke('diff', { observation: note, confirm: never })
  assert.equal(held.held, true); assert.equal(read(review.worktree), 'in-progress manual edit')
  await assert.rejects(p.invoke('diff', { observation: { ...note, generation: 'stale' }, confirm: never }), /no longer current/)
})

test('a last-second edit to the review cancels adoption of an earlier export', async t => {
  const p = await setup(t), vm = p.remote(await p.invoke('sync'))
  put(vm, 'remote')
  const { worktree } = await p.invoke('diff')
  await assert.rejects(p.invoke('merge', { confirm: async () => {
    put(worktree, 'edited while confirming')
    return true
  } }), /changed|unsafe/)
  assert.equal(read(p.repo), base)
  assert.equal(read(worktree), 'edited while confirming')
  assert.equal(p.state().pending, null)
})

test('an interruption fences all other targets until the owning state has settled', async t => {
  const p = await setup(t)
  const ctx = { home: p.home, repo: p.repo, target: p.target }
  await assert.rejects(withSyncState(ctx, async ({ root, save }) => {
    save({ pending: { kind: 'merge', dir: join(root, 'no-receipt-yet') } })
    throw Error('simulated crash before transaction')
  }), /simulated crash/)
  const other = { ...ctx, target: 'm_another' }
  await assert.rejects(withSyncState(other, () => assert.fail('no capture during recovery')), /Interrupted sync/)
  await withSyncState(ctx, ({ state }) => assert.equal(state.pending, null))
  await withSyncState(other, ({ state }) => assert.equal(state.target, other.target))
})

test('a real interrupted apply reports its recovery path and fences other target uploads', async t => {
  const p = await setup(t), vm = p.remote(await p.invoke('sync'))
  put(vm, 'new story'); put(vm, 'new extra', 'extra')
  await p.invoke('diff')
  const link = fs.linkSync
  const fault = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === join(p.repo, 'story')) throw Error('simulated install failure')
    return link(from, to)
  })
  await assert.rejects(p.invoke('merge'), /partially changed.*instabox undo m_/)
  fault.mock.restore()
  assert.equal(read(p.repo, 'extra'), 'new extra')
  assert.equal(existsSync(join(p.repo, 'story')), false)
  await assert.rejects(p.invoke('sync', { run: offline }, { target: 'm_other' }), /Interrupted sync/)
  await assert.rejects(p.invoke('diff'), /Interrupted local integration/)
  await p.invoke('undo')
  assert.equal(read(p.repo), base)
  assert.equal(read(p.repo, 'extra'), 'leave me')
  assert.equal(p.state().pending, null)
  assert.equal((await p.invoke('conflicts')).conflicts.length, 0)
})

test('refresh recovers a damaged preview, and a changed patch cannot be approved', async t => {
  const p = await setup(t), vm = p.remote(await p.invoke('sync'))
  put(vm, 'remote text')
  const review = await p.invoke('diff')
  unlinkSync(join(review.worktree, '.git'))
  await assert.rejects(p.invoke('merge'))
  const fresh = await p.invoke('diff')
  assert.notEqual(fresh.worktree, review.worktree)
  await assert.rejects(p.invoke('merge', { confirm: async () => {
    writeFileSync(fresh.patch, 'not the reviewed patch')
    return true
  } }), /changed/)
  assert.equal(read(p.repo), base)
  assert.equal(read(review.worktree), 'remote text')
})

test('a crash after transaction commit is recovered from its receipt, never replayed', async t => {
  const p = await setup(t), vm = p.remote(await p.invoke('sync'))
  put(vm, 'after')
  await p.invoke('diff')
  const prior = p.state()
  await p.invoke('merge')
  const { undo, head, owned } = p.state()
  publish(p.stateFile, { ...prior, pending: { dir: undo.dir, kind: 'merge', head, owned } }, true)
  await assert.rejects(p.invoke('merge', { confirm: () => assert.fail('never replay') }), /No pending review/)
  assert.equal(read(p.repo), 'after')
  await p.invoke('undo')
  assert.equal(read(p.repo), base)
})
