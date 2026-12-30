import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { live } from '../live.js'
import { checkpoint } from '../remote/checkpoint.mjs'
import { sync } from '../sync.js'
import { registerControls } from '../index.js'
import { digest, publish } from '../storage.js'
import { packageResult, request, stage } from '../protocol.js'
import { claimJob, openJournal } from '../jobs.js'
import { releaseDigest } from '../release.js'
import { fixture, scope } from './fixtures/cloud.mjs'

// Simulate the two provider interfaces only. Exercise allocation and scoped
// registry, real staged bytes, journal, inbox and artifact code on both sides.
const task = 'Test "one".\n  Preserve this text.  '
async function pilot(t) {
  const f = fixture(t), home = realpathSync(f.home)
  const { promoted } = await f.promote(await f.build())
  const profile = JSON.parse(readFileSync(new URL('fixtures/daily.json', import.meta.url)))
  profile.snapshotId = promoted.id
  profile.imageDigest = promoted.digest
  profile.roles.main.model = 'fixture/mock'
  const repo = join(home, 'repo'), dir = join(home, 'vm'), uploads = join(home, 'uploads')
  for (const path of [repo, uploads, join(home, 'profiles')]) mkdirSync(path)
  const profilePath = join(home, 'profiles/daily.json')
  publish(profilePath, profile)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@fixture.invalid', ...args],
    { cwd: repo, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
  git('init', '-q')
  writeFileSync(join(repo, 'source'), 'base')
  git('add', 'source'); git('commit', '-qm', 'base')
  writeFileSync(join(repo, 'source'), 'approved')
  const flags = {}, log = []
  let journal, binding, started = 0
  async function run(args, opts = {}) {
    const [cmd] = args
    if (cmd !== 'push' && cmd !== 'exec') return f.run(args, opts)
    log.push(args)
    assert.ok(!JSON.stringify(args).includes(task))
    if (cmd === 'push') {
      const local = args.find(arg => arg.startsWith(home + '/'))
      const remote = args.find(arg => arg.startsWith('/data/home/.piib/'))
      assert.equal(basename(local), basename(remote))
      copyFileSync(local, join(uploads, basename(local)))
      return { id: args[1], local, remote, kind: 'file', files: 1, compressedBytes: readFileSync(local).length }
    }
    assert.ok(args.includes('/opt/pi-instabox/app/remote/entry.mjs'))
    const jobId = args.at(-1)
    if (args.includes('--background')) {
      assert.equal(++started, 1)
      assert.equal(jobId, binding.jobId)
      assert.equal(claimJob(dir, binding.envelopeDigest).task, task)
      journal = openJournal(dir, binding.envelopeDigest)
      const { sessionId, epoch, attempt } = binding, rpcId = randomUUID()
      journal.record('accepted', { execution: 'running', rpcId,
        accepted: { sessionId, epoch, attempt, rpcId, at: Date.now(), disposition: 'started' } })
      if (journal.input.coding?.autonomous) {
        assert.ok(args.includes('--preserve-env=PIIB_DEEPSEEK'))
        journal.record('request-main', { inference: { role: 'main', model: journal.input.coding.models.main,
          id: randomUUID(), digest: journal.input.coding.source } })
      } else journal.record('decision', { execution: 'waiting', decision: { id: randomUUID(), expires: journal.input.deadline } })
      if (flags.lost) throw Error('ambiguous provider receipt')
      return { jobId: 'abcd1234', pid: 123 }
    }
    const body = JSON.parse(opts.input)
    let result
    if (body.kind === 'hello') result = { version: 1, releaseDigest: releaseDigest(), now: Date.now() + (flags.skew || 0) }
    else if (body.kind === 'checkpoint') result = checkpoint(dir, jobId, body, releaseDigest(), () => true)
    else if (body.kind === 'stage') {
      binding = body.binding
      result = await stage(dir, uploads, jobId, binding, releaseDigest())
    } else {
      result = request(dir, jobId, body)
      if (body.kind === 'control' && flags.dropAck) throw Error('fixture transport failure')
      if (body.kind === 'control' && flags.wrongAck) result.submitted = randomUUID()
      if (flags.bad && result.state) result.state.epoch = randomUUID()
      if (flags.corrupt && body.kind === 'chunk') result.data = 'bad'
    }
    return { exitCode: 0, truncated: false, timedOut: false, stderr: '', stdout: JSON.stringify(result) + '\n' }
  }
  run.scope = f.run.scope
  run.waitJob = async () => ({ jobId: 'abcd1234', status: 'exited', exitCode: 124 })
  const options = { repo, run, home, confirm: async () => true, decide: async () => true }
  const launch = opts => live({ action: 'run', target: 'daily', text: task }, { ...options, ...opts })
  const workspace = opts => live({ action: 'workspace', target: 'daily', text: task }, { ...options, ...opts })
  const act = (action, text, opts) => live({ action, target: binding?.jobId, text }, { ...options, ...opts })
  async function finish(execution = 'settled', guard = 'exited') {
    journal.record(execution, { execution, decision: null })
    publish(join(dir, 'guard.json'), { binding, state: guard, reportedAt: Date.now(), pid: process.pid, deadline: journal.input.deadline })
    if (guard !== 'stop-unconfirmed') await packageResult(dir)
  }
  return { f, log, flags, repo, dir, home, run, launch, workspace, act, finish, profile, profilePath,
    get binding() { return binding }, get journal() { return journal }, get starts() { return started } }
}

test('approved autonomous launch returns after background start, never invokes local inference, and can be observed or cancelled', async t => {
  const p = await pilot(t)
  const profile = JSON.parse(readFileSync(new URL('fixtures/autonomous.json', import.meta.url)))
  profile.snapshotId = p.profile.snapshotId
  profile.imageDigest = p.profile.imageDigest
  publish(join(p.home, 'profiles/autonomous.json'), profile)
  writeFileSync(join(p.repo, 'main.py'), 'print(42)\n')
  execFileSync('git', ['add', 'main.py'], { cwd: p.repo })
  const request = { action: 'code', target: 'autonomous', autonomous: true, focus: ['main.py'], text: task }
  const never = () => assert.fail('host inference or clarification')
  const options = { home: p.home, repo: p.repo, run: p.run, confirm: async msg => {
    assert.match(msg, /PIIB_DEEPSEEK/)
    assert.match(msg, /while this Mac is offline/)
    return true
  }, discoverModels: never, infer: never, clarify: never }
  await assert.rejects(live(request, options), /autonomous access/)
  assert.equal(p.starts, 0)
  assert.equal(p.log.length, 0)
  p.f.flags.autonomous = true
  const started = await live(request, options)
  assert.equal(started.follow.target, p.binding.jobId)
  assert.equal(p.starts, 1)
  assert.ok(p.log.at(-1).includes('--background'))
  const status = await p.act('status')
  assert.match(status.summary, /Accepted — safe to detach/)
  assert.doesNotMatch(status.summary, /pickup|host connection required/)
  await assert.rejects(p.act('pickup'), /no host inference/)
  await p.act('cancel')
  assert.equal(p.journal.nextCommand().command.kind, 'cancel')
})

test('live controls through a recording provider: preview, stage, attach, steer, answer, stop and multi-chunk fetch', async t => {
  const p = await pilot(t)
  const result = await p.launch({ confirm: async text => {
    assert.ok(text.includes(JSON.stringify(task)) && text.includes('source') && text.includes('billable'))
    return true
  } })
  assert.match(result.summary, /not yet Accepted/)
  assert.match((await p.act('jobs')).summary, new RegExp(p.binding.jobId))
  const view = await p.act('attach')
  assert.match(view.summary, /Accepted — safe to detach/)
  assert.match(view.summary, /1:accepted/)
  assert.match((await p.act('attach')).summary, /1:accepted/) // not durably displayed yet
  await view.displayed()
  assert.doesNotMatch((await p.act('attach')).summary, /1:accepted/)
  assert.match((await p.act('steer', 'more')).summary, /submitted/)
  assert.match((await p.act('steer', 'more')).summary, /already recorded/)
  const pending = p.journal.nextCommand()
  assert.equal(pending.command.text, 'more')
  pending.update('observed')
  assert.match((await p.act('decisions', undefined, { decide: async () => undefined })).summary, /No answer/)
  await p.act('decisions')
  const answer = p.journal.nextCommand()
  assert.equal(answer.command.confirmed, true)
  answer.update('observed')
  const candidate = randomBytes(270_000)
  writeFileSync(join(p.dir, 'work/repo/source'), candidate)
  writeFileSync(join(p.repo, 'source'), 'local edit')
  await p.finish()
  p.flags.corrupt = true
  await assert.rejects(p.act('fetch'), /evidence/)
  p.flags.corrupt = false
  const { summary } = await p.act('fetch')
  assert.match(summary, /not verified/)
  assert.match(summary, /conflicts: \["source"\]/)
  assert.equal(readFileSync(join(p.repo, 'source'), 'utf8'), 'local edit')
  assert.deepEqual(readFileSync(join(summary.match(/Review: (.*)/)[1], 'source')), candidate)
  assert.equal(p.f.db().machines[0].activeJob, undefined)
  assert.equal(p.f.machines.size, 1)
  assert.match((await p.act('reconcile')).summary, /Provider: exited\/124/)
  assert.equal(p.starts, 1)
})

async function idleWorkspace(t) {
  const p = await pilot(t)
  await p.workspace({ confirm: async text => {
    assert.match(text, /Persistent workspace[\s\S]+10 minutes[\s\S]+120 minutes/)
    return true
  } })
  const vm = p.f.machines.get(p.journal.input.machineId)
  assert.equal(vm.autoSuspendAfterSeconds, 600)
  assert.equal(p.f.creates.filter(c => c.args.includes('--auto-suspend')).length, 1)
  assert.equal(p.f.db().machines[0].workspace, true)
  assert.equal(p.journal.input.workspace, true)
  await assert.rejects(p.act('continue', 'too early'), /not idle/)
  await assert.rejects(p.act('close'), /not idle/)
  await p.act('decisions')
  p.journal.nextCommand().update('observed', { decision: null })
  p.journal.record('turn-settled', { execution: 'idle', turn: 1, idleSince: Date.now() })
  return { p, vm }
}

function pause(vm) {
  Object.assign(vm, { state: 'suspended', runtime: { ready: false } })
}

test('workspace: one launch, immutable session and input, warm reuse, automatic wake and sealed close', async t => {
  const { p, vm } = await idleWorkspace(t)
  const deadline = p.journal.input.deadline, expiry = vm.deleteAt, session = p.binding.sessionId
  const calls = p.f.creates.length
  const view = await p.act('attach')
  assert.equal(view.stopFollowing, true)
  assert.ok(!view.terminal)
  assert.match(view.summary, /task 1 complete.*10m/)
  assert.ok(view.summary.includes('/instabox continue ' + p.binding.jobId))
  assert.match((await p.act('jobs')).summary, /workspace/)
  await assert.rejects(p.act('steer', 'wrong channel'), /Use continue/)
  await assert.rejects(p.act('fetch'), /No sealed/)
  await assert.rejects(p.f.call('remove', vm.id), /active job/)
  writeFileSync(join(p.repo, 'source'), 'unsent local edit')
  writeFileSync(join(p.dir, 'work/repo/source'), 'edited in workspace')
  for (const turn of [2, 3]) {
    const text = `Remote task ${turn}: café → 東京`
    if (turn === 3) {
      pause(vm)
      const before = p.log.length
      for (const action of ['attach', 'status', 'reconcile']) {
        const result = await p.act(action)
        assert.equal(result.stopFollowing, true)
        assert.match(result.summary, /suspended/)
      }
      assert.equal(p.log.length, before, 'no exec while suspended')
      await assert.rejects(p.act('continue', text, { confirm: async () => false }), /Cancelled/)
      assert.equal(p.f.flags.resumes, undefined)
    }
    await p.act('continue', text, { confirm: async message => {
      assert.ok(message.includes(JSON.stringify(text)) && message.includes(p.binding.jobId))
      assert.equal(message.includes('Resume billable'), turn === 3)
      return true
    } })
    assert.equal(readFileSync(join(p.dir, 'work/repo/source'), 'utf8'), 'edited in workspace')
    assert.match((await p.act('continue', text)).summary, /already recorded/)
    const next = p.journal.nextCommand()
    assert.equal(next.command.text, text)
    assert.equal(next.command.kind, 'continue')
    assert.equal(p.journal.state.execution, 'dispatching')
    next.update('started', { execution: 'running' })
    assert.equal(p.journal.nextCommand(), undefined)
    Object.assign(next.receipt, { status: 'settled', rpcId: randomUUID(), disposition: 'started', textDigest: digest(text) })
    p.journal.record('turn-settled', { execution: 'idle', turn, idleSince: Date.now() })
    assert.equal(p.journal.state.sessionId, session)
    assert.equal(p.journal.state.deadline, deadline)
    assert.equal(vm.deleteAt, expiry)
    assert.ok(!JSON.stringify(p.f.db()).includes(text))
  }
  assert.equal(p.f.flags.resumes, 1)
  assert.equal(p.starts, 1)
  assert.equal(p.f.creates.length, calls)
  assert.equal(p.log.filter(args => args[0] === 'push').length, 2)
  await p.act('close')
  const close = p.journal.nextCommand()
  assert.equal(close.command.kind, 'close')
  assert.equal(p.journal.state.execution, 'closing')
  close.update('closed')
  await p.finish()
  assert.match((await p.act('fetch')).summary, /Complete diagnostic/)
  await assert.rejects(p.act('continue', 'not again'), /closed/)
  assert.equal(p.f.db().machines[0].activeJob, undefined)
  assert.equal(readFileSync(join(p.repo, 'source'), 'utf8'), 'unsent local edit')
})

test('a forged idle turn count or reused RPC identity cannot admit a new task', async t => {
  const { p } = await idleWorkspace(t)
  p.journal.record('turn-settled', { turn: 2 })
  await assert.rejects(p.act('continue', 'no prior receipt'), /evidence/)
  p.journal.state.commands.push({ kind: 'continue', id: randomUUID(), status: 'settled', disposition: 'started',
    rpcId: p.journal.state.rpcId, textDigest: digest('test') })
  p.journal.record('progress')
  await assert.rejects(p.act('continue', 'repeated RPC'), /evidence/)
  assert.equal(p.journal.nextCommand(), undefined)
})

test('single-use worker cannot opt in after launch, and an unverified idle duration blocks staging', async t => {
  const p = await pilot(t)
  await p.launch()
  assert.ok(!p.f.creates.some(r => r.args.includes('--auto-suspend')))
  for (const action of ['continue', 'resume', 'close']) await assert.rejects(p.act(action, 'no'), /Not a persistent/)
  const q = await pilot(t)
  q.f.flags.machine = { autoSuspendAfterSeconds: 1800 }
  await assert.rejects(q.workspace(), /ten-minute/)
  assert.equal(q.starts, 0)
  assert.equal(q.log.length, 0)
})

test('sleeping workspace: no wake for a different checkout, identity, access, expiry, policy, profile or exhausted window', async t => {
  const { p, vm } = await idleWorkspace(t)
  pause(vm)
  const send = opts => p.act('continue', 'next', opts)
  await assert.rejects(send({ repo: p.home }), /checkout/)
  for (const fields of [{ state: 'stopped' }, { deleteAt: new Date().toISOString() }, { autoSuspendAfterSeconds: 1800 },
    { vault: true }, { snapshot: { id: 'other' } }, { metadata: { piib: 'other' } }]) {
    p.f.flags.get = fields
    await assert.rejects(send())
  }
  delete p.f.flags.get
  p.f.flags.delivery = { items: ['not empty'] }
  await assert.rejects(send(), /access/)
  delete p.f.flags.delivery
  await assert.rejects(send({ confirm: async () => {
    publish(p.profilePath, { ...p.profile, revision: p.profile.revision + 1 }, true)
    return true
  } }), /profile/)
  publish(p.profilePath, p.profile, true)
  t.mock.method(Date, 'now', () => p.journal.input.deadline - 60_000)
  await assert.rejects(send(), /cutoff/)
  assert.equal(p.f.flags.resumes, undefined)
  assert.equal(p.journal.nextCommand(), undefined)
})

test('manual workspace resume preserves a waiting decision; automatic wake rechecks access before any exec', async t => {
  const p = await pilot(t)
  await p.workspace()
  const vm = p.f.machines.get(p.journal.input.machineId)
  pause(vm)
  const decision = p.journal.state.decision
  await p.act('resume')
  assert.equal(p.journal.state.decision, decision)
  assert.equal(p.journal.nextCommand(), undefined)
  assert.equal(p.f.flags.resumes, 1)
  const { p: q, vm: other } = await idleWorkspace(t)
  pause(other)
  q.f.flags.afterWake = { vault: true }
  const before = q.log.length
  await assert.rejects(q.act('continue', 'no'), /Resume unconfirmed/)
  assert.equal(q.log.length, before)
  assert.equal(q.journal.nextCommand(), undefined)
})

test('a task arriving during provider suspension waits for a stable state; status never wakes it', async t => {
  const { p, vm } = await idleWorkspace(t)
  pause(vm)
  let transitions = 2
  p.f.flags.get = { get state() { return transitions-- > 0 ? 'suspending' : vm.state } }
  const before = p.log.length
  assert.match((await p.act('status')).summary, /suspending/)
  assert.equal(p.log.length, before)
  assert.equal(p.f.flags.resumes, undefined)
  await p.act('continue', 'after suspension')
  assert.equal(p.f.flags.resumes, 1)
  assert.equal(p.journal.nextCommand().command.text, 'after suspension')
})

test('a stale guest clock stays blocked after resume even when the machine is already warm', async t => {
  const { p, vm } = await idleWorkspace(t)
  pause(vm)
  p.flags.skew = -600_000
  await assert.rejects(p.act('continue', 'no'), /clock/)
  assert.equal(vm.state, 'running')
  await assert.rejects(p.act('continue', 'still no'), /clock/)
  assert.equal(p.f.flags.resumes, 1)
  assert.equal(p.journal.nextCommand(), undefined)
})

test('lost workspace wake response requires positive recovery; no task, second wake or replay', async t => {
  const { p, vm } = await idleWorkspace(t)
  pause(vm)
  p.f.flags.lostResume = true
  await assert.rejects(p.act('continue', 'do not repeat'), /Resume unconfirmed.*reconcile op_/)
  const op = p.f.db().operations[0]
  assert.equal(op.phase, 'uncertain')
  await assert.rejects(p.act('resume'), /reconcile op_/)
  await assert.rejects(p.act('continue', 'do not repeat'), /reconcile op_/)
  p.f.flags.delivery = { items: ['changed'] }
  assert.equal((await p.f.call('reconcile', op.id)).phase, 'uncertain')
  delete p.f.flags.delivery
  assert.equal((await p.f.call('reconcile', op.id)).phase, 'recovered')
  assert.equal(p.f.flags.resumes, 1)
  assert.equal(p.journal.nextCommand(), undefined)
  assert.equal(p.starts, 1)
})

test('a wake lost across another idle period can be reconciled as paused without replay', async t => {
  const { p, vm } = await idleWorkspace(t)
  pause(vm)
  p.f.flags.lostResume = true
  await assert.rejects(p.act('resume'), /Resume unconfirmed/)
  const op = p.f.db().operations[0]
  pause(vm)
  await assert.rejects(p.f.call('reconcile', op.id, { confirm: async message => {
    assert.match(message, /earlier wake is not confirmed/)
    Object.assign(vm, { state: 'running', runtime: { ready: true } })
    return true
  } }), /identity changed/)
  pause(vm)
  const outcome = await p.f.call('reconcile', op.id)
  assert.equal(outcome.phase, 'recovered')
  assert.match(outcome.next, /paused.*unknown/)
  assert.equal(p.f.db().operations[0].steps.at(-1).status, 'observed-paused')
  assert.equal(p.f.flags.resumes, 1)
  assert.equal(p.journal.nextCommand(), undefined)
})

test('automatic round trip: real controls, journal, idle delta, next turn and guard-sealed archive', { timeout: 45_000 }, async t => {
  const p = await pilot(t), { home, repo, run } = p
  const opt = process.env.PI_INSTABOX_AUTO_SYNC
  delete process.env.PI_INSTABOX_AUTO_SYNC
  t.after(() => { if (opt !== undefined) process.env.PI_INSTABOX_AUTO_SYNC = opt })
  const rows = [], source = join(repo, 'source'), index = readFileSync(join(repo, '.git/index'))
  let send, notice = Promise.withResolvers(), error
  const ctx = { mode: 'tui', hasUI: true, source: 'interactive', cwd: repo, ui: {
    confirm: () => true, select: () => 'Allow once',
    notify(text, level) {
      if (level === 'error') error = text
      if (error || text.includes('Decision pending;') || text.startsWith('Automatic review')) notice.resolve(text)
    },
  } }
  registerControls({ registerCommand(_, command) { send = args => command.handler(args, ctx) } },
    (r, o) => live(r, { ...o, home, run }), () => assert.fail('unexpected manager action'), async (r, o) => {
      if (r.action === 'diff') {
        assert.ok(o.observation); assert.equal(o.confirm, undefined)
        const result = await sync(r, { ...o, home, run })
        rows.push({ kind: o.observation.kind, result })
        return result
      }
      assert.equal(r.action, 'merge')
      return sync(r, { ...o, home, run })
    })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  async function tick(pattern) {
    t.mock.timers.tick(3000)
    const text = await notice.promise
    assert.equal(error, undefined); assert.match(text, pattern)
    notice = Promise.withResolvers()
    await setImmediate()
  }
  await send(`workspace daily ${task}`)
  await tick(/Decision pending/)
  const id = p.binding.jobId
  await send(`decisions ${id}`)
  p.journal.nextCommand().update('observed', { decision: null })
  writeFileSync(join(p.dir, 'work/repo/added'), '新')
  writeFileSync(source, 'unsent edit')
  p.journal.record('turn-settled', { execution: 'idle', turn: 1, idleSince: Date.now() })
  await tick(/Automatic review/)
  assert.equal(rows[0].result.transferredBytes, 3)
  assert.equal(readFileSync(join(rows[0].result.worktree, 'source'), 'utf8'), 'unsent edit')
  assert.ok(!existsSync(join(repo, 'added')))
  await send(`merge ${id}`)
  assert.equal(readFileSync(join(repo, 'added'), 'utf8'), '新')
  await send(`continue ${id} next`)
  const next = p.journal.nextCommand()
  Object.assign(next.receipt, { status: 'settled', rpcId: randomUUID(), disposition: 'started', textDigest: digest('next') })
  p.journal.record('turn-settled', { execution: 'idle', turn: 2, idleSince: Date.now() })
  await tick(/Automatic review/)
  assert.equal(rows[1].result.transferredBytes, 0)
  await send(`close ${id}`)
  p.journal.nextCommand().update('closed')
  await p.finish()
  await tick(/Automatic review/)
  assert.ok(rows[2].result.transferredBytes > 0)
  assert.deepEqual(rows.map(row => row.kind), ['idle', 'idle', 'sealed'])
  assert.equal(p.starts, 1); assert.equal(p.log.filter(a => a[0] === 'push').length, 2)
  assert.deepEqual(readFileSync(join(repo, '.git/index')), index)
  assert.equal(readFileSync(source, 'utf8'), 'unsent edit')
})

test('idle follower suppresses cursor-only changes, then displays new events and a fresh attachment', async t => {
  const p = await pilot(t)
  await p.launch()
  const messages = [], ctx = { mode: 'tui', hasUI: true, ui: { notify: message => messages.push(message) } }
  let send, read
  registerControls({ registerCommand(_, command) { send = args => command.handler(args, ctx) } }, async req => {
    const result = await p.act(req.action)
    read?.resolve()
    return result
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  async function follow() {
    read = Promise.withResolvers()
    t.mock.timers.tick(3000)
    await read.promise
    await setImmediate()
  }
  const attach = 'attach ' + p.binding.jobId
  await send(attach)
  assert.match(messages[0], /1:accepted 2:decision/)
  await follow()
  assert.equal(messages.length, 1, 'acknowledging already printed events is not a state change')
  p.journal.record('progress')
  await follow()
  assert.match(messages[1], /3:progress/)
  assert.doesNotMatch(messages[1], /1:accepted/)
  await follow()
  assert.equal(messages.length, 2)
  await send('detach')
  await send(attach)
  assert.match(messages.at(-1), /Decision pending/)
  assert.doesNotMatch(messages.at(-1), /3:progress/)
  // No journal event is needed for a time-based loss of control.
  const count = messages.length
  t.mock.method(Date, 'now', () => p.journal.input.deadline)
  await follow()
  assert.equal(messages.length, count + 1)
  assert.doesNotMatch(messages.at(-1), /Decision pending|safe to detach/)
  await send('detach')
})

test('provider exit without a guard receipt overrides stale running status, never authorizes retry', async t => {
  const p = await pilot(t)
  await p.launch()
  const { summary } = await p.act('reconcile')
  assert.match(summary, /exited\/124.*Stop unconfirmed/)
  assert.doesNotMatch(summary, /safe to detach/)
  assert.equal(p.f.db().machines[0].activeJob, p.binding.jobId)
  assert.equal(p.starts, 1)
})

for (const fault of ['dropAck', 'wrongAck']) {
  test(`uncertain control acknowledgement (${fault}) directs recovery without a second write`, async t => {
    const p = await pilot(t)
    await p.launch()
    p.flags[fault] = true
    const text = 'café → 東京\nkeep the source unchanged'
    await assert.rejects(p.act('steer', text), err => {
      assert.match(err.message, /Delivery unknown.*Do not resubmit/)
      assert.ok(err.message.includes('/instabox reconcile ' + p.binding.jobId))
      assert.doesNotMatch(err.message, /café|fixture transport failure/)
      return true
    })
    const prior = await p.act('steer', text)
    assert.match(prior.summary, /already recorded/)
    const only = p.journal.nextCommand()
    assert.ok(prior.summary.includes(only.command.id))
    assert.equal(only.command.text, text)
    only.update('delivered')
    assert.equal(p.journal.nextCommand(), undefined)
    assert.match((await p.act('attach')).summary, /steer:delivered/)
    assert.equal(p.starts, 1)
  })
}

test('lost background response reconciles from the VM without a retry or false cancellation', async t => {
  const p = await pilot(t)
  p.flags.lost = true
  await assert.rejects(p.launch(), /Start uncertain/)
  assert.match((await p.act('reconcile')).summary, /Accepted — safe to detach/)
  assert.match((await p.act('cancel')).summary, /not yet observed/)
  const entry = p.journal.nextCommand()
  assert.equal(entry.command.kind, 'cancel')
  entry.update('stopped')
  await p.finish('stopping', 'stop-unconfirmed')
  assert.match((await p.act('attach')).summary, /stop-unconfirmed/)
  await assert.rejects(p.act('fetch'), /No sealed/)
  assert.equal(p.f.db().machines[0].activeJob, p.binding.jobId)
  assert.equal(p.starts, 1)
})

test('different account, wrong machine, stale epoch and forged lease never gain control', async t => {
  const p = await pilot(t)
  await p.launch()
  const n = p.log.length
  p.f.flags.scope = { ...scope, account: 'other' }
  await assert.rejects(p.act('attach'), /No matching/)
  delete p.f.flags.scope
  p.f.flags.get = { metadata: { piib: 'wrong' } }
  await assert.rejects(p.act('steer', 'ignored'), /identity/)
  assert.equal(p.log.length, n)
  delete p.f.flags.get
  p.flags.bad = true
  await assert.rejects(p.act('decisions'), /evidence/)
  assert.throws(() => request(p.dir, p.binding.jobId, { kind: 'view', binding: { ...p.binding, lease: randomUUID() } }))
  assert.equal(p.journal.nextCommand(), undefined)
})

test('external inference, profile drift during confirmation and excessive skew fail closed', async t => {
  const p = await pilot(t)
  const initial = p.f.creates.length
  const change = model => publish(p.profilePath, { ...p.profile,
    roles: { ...p.profile.roles, main: { limit: 1, model } } }, true)
  change('fixture/other')
  await assert.rejects(p.launch(), /No live inference/)
  change('fixture/mock')
  const swapped = () => assert.fail('Never allocate from a profile swapped during scope lookup')
  swapped.scope = async () => { change('fixture/other'); return scope }
  await assert.rejects(p.launch({ run: swapped }), /Profile changed/)
  change('fixture/mock')
  await assert.rejects(p.launch({ confirm: async () => { change('fixture/other'); return true } }), /changed/)
  assert.equal(p.f.creates.length, initial)
  change('fixture/mock')
  p.flags.skew = 120_000
  await assert.rejects(p.launch(), /not launched/)
  assert.equal(p.starts, 0)
  assert.ok(!existsSync(p.dir))
  assert.equal(p.f.db().machines[0].activeJob, undefined)
})
