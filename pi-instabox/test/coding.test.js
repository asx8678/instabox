import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { registerControls, parse } from '../index.js'
import { live } from '../live.js'
import { sync } from '../sync.js'
import { claimJob, openJournal } from '../jobs.js'
import { request, packageResult, stage } from '../protocol.js'
import { releaseDigest } from '../release.js'
import { codingControl } from '../remote/coding-control.mjs'
import { allowed, roles, route, validCoding } from '../remote/coding-contract.mjs'
import { candidate, original } from '../remote/retry.mjs'
import { digest, publish } from '../storage.js'
import { fixture } from './fixtures/cloud.mjs'

const expr = 'previousKey === eventKey && previousId !== null ? previousId : nextId'
const models = { main: allowed[0], implementer: allowed[0], verifier: allowed[1] }
const file = 'retry.mjs'

// Simulate only the cloud, the Linux process boundary and provider answers.
// Use real approval, scoped ownership, protocol, command inbox and local Git.
async function connected(t) {
  const f = fixture(t), home = realpathSync(f.home)
  const { promoted } = await f.promote(await f.build())
  const repo = join(home, 'repo'), dir = join(home, 'vm'), upload = join(home, 'upload')
  for (const path of [join(home, 'profiles'), repo, upload]) mkdirSync(path, { mode: 0o700 })
  const profile = JSON.parse(readFileSync(new URL('fixtures/connected.json', import.meta.url)))
  Object.assign(profile, { name: 'daily', snapshotId: promoted.id, imageDigest: promoted.digest })
  publish(join(home, 'profiles/daily.json'), profile)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=dev@invalid', ...args], {
    cwd: repo, env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '-q', '--template=')
  const source = join(repo, file)
  writeFileSync(source, 'committed'); git('add', file); git('commit', '-qm', 'base'); writeFileSync(source, original)
  const index = readFileSync(join(repo, '.git/index'))
  const calls = [], flags = {}, answers = ['Use stable IDs for retries.', expr, 'APPROVE']
  let binding, journal, controller, launches = 0
  function ask(index) {
    const role = roles[index]
    controller.event({ type: 'piib_inference', id: randomUUID(), role, model: models[role],
      digest: digest(index === 2 ? candidate(expr) : original), ...(index === 2 && { implementation: 'real-child-id' }) })
  }
  async function run(args, options) {
    if (args[0] === 'push') {
      const local = args.find(s => s.startsWith(home + '/')), remote = args.find(s => s.startsWith('/data/home/'))
      copyFileSync(local, join(upload, basename(local)))
      return { id: args[1], local, remote, kind: 'file', files: 1, compressedBytes: readFileSync(local).length }
    }
    if (args[0] !== 'exec') return f.run(args, options)
    const target = args.at(-1)
    if (args.includes('--background')) {
      assert.equal(++launches, 1)
      const input = claimJob(dir, binding.envelopeDigest)
      journal = openJournal(dir, binding.envelopeDigest)
      const { attempt, epoch, sessionId } = binding, rpcId = randomUUID()
      journal.record('accepted', { execution: 'running', rpcId, accepted: { attempt, epoch, sessionId, rpcId,
        disposition: 'started', at: Date.now() } })
      controller = codingControl(input.coding, journal.state, journal.record)
      ask(0)
      return { jobId: 'test1234', pid: 123 }
    }
    const body = JSON.parse(options.input)
    let value
    if (body.kind === 'hello') value = { version: 1, releaseDigest: releaseDigest(), now: Date.now() }
    else if (body.kind === 'stage') {
      binding = body.binding
      value = await stage(dir, upload, target, binding, releaseDigest())
    } else {
      value = request(dir, target, body)
      if (body.kind === 'control') {
        const index = journal.state.commands.length
        await controller.answer(journal.nextCommand(), { async send(msg) {
          assert.equal(msg.text, index === 1 ? candidate(expr) : answers[index])
          if (index === 1) writeFileSync(join(dir, 'work/repo', file), msg.text)
        } })
        if (index < 2) ask(index + 1)
        else {
          controller.event({ type: 'piib_result', implementation: 'real-child-id', verifier: 'other-child-id',
            digest: digest(candidate(expr)), verdict: answers[2], tests: { passed: !flags.failed, cases: 144 } })
          if (flags.drift) writeFileSync(join(dir, 'work/repo', file), original)
          journal.record('settled', { execution: 'settled' })
          publish(join(dir, 'guard.json'), { state: 'exited', binding, pid: process.pid, reportedAt: Date.now(), deadline: journal.input.deadline })
          await packageResult(dir)
        }
        if (flags.disconnect && index === 0) flags.disconnect.abort()
      }
    }
    return { exitCode: 0, truncated: false, timedOut: false, stderr: '', stdout: JSON.stringify(value) }
  }
  run.scope = f.run.scope
  const options = { repo, home, run, confirm: async () => true,
    discoverModels: async names => assert.deepEqual(names, [allowed[0], allowed[1]]),
    infer: async (model, prompt) => {
      assert.equal(model, models[roles[calls.length]]); assert.ok(prompt.includes(original))
      calls.push(model)
      return { text: answers[calls.length - 1], model, usage: { input: 123, output: 20, cost: null } }
    },
  }
  return { options, f, calls, flags, answers, get target() { return binding.jobId }, get launches() { return launches },
    untouched() { assert.equal(readFileSync(source, 'utf8'), original); assert.deepEqual(readFileSync(join(repo, '.git/index')), index) } }
}

const start = parse('code daily --retry-pilot')
test('connected pilot disconnects, read-only viewers do not infer, explicit pickup completes two distinct roles and seals one review', async t => {
  const p = await connected(t), { options, flags } = p
  flags.disconnect = new AbortController()
  await assert.rejects(live(start, { ...options, signal: flags.disconnect.signal }), { name: 'AbortError' })
  const target = p.target
  assert.equal(p.calls.length, 1)
  await live({ action: 'status', target }, options)
  await assert.rejects(live({ action: 'steer', target, text: 'change task' }, options), /fixed at approval/)
  await assert.rejects(live({ action: 'decisions', target }, options), /fixed at approval/)
  await assert.rejects(live({ action: 'pickup', target }, { ...options, confirm: async () => false }), /No further/)
  assert.equal(p.calls.length, 1)
  const done = await live(parse('pickup ' + target), options)
  assert.equal(p.launches, 1); assert.deepEqual(p.calls, Object.values(models))
  assert.equal(done.observation.checkpoint.kind, 'sealed')
  const review = await sync({ action: 'diff', target }, { ...options, observation: done.observation.checkpoint })
  assert.deepEqual(review.coding.tests, { passed: true, cases: 144 })
  assert.equal(readFileSync(join(review.worktree, file), 'utf8'), candidate(expr)); p.untouched()
  assert.equal(p.f.db().machines[0].activeJob, undefined)
})

test('a changed candidate after an actual approval cannot enter a merge worktree', async t => {
  const p = await connected(t)
  p.flags.drift = true
  await live(start, p.options)
  await assert.rejects(sync({ action: 'diff', target: p.target }, p.options), /coding evidence/)
  await assert.rejects(sync({ action: 'merge', target: p.target }, p.options), /No pending review/)
  p.untouched()
})

test('no fallback, charged launch or inference for missing models, re-used diagnostic entry or revoked UI', async t => {
  const p = await connected(t), before = p.f.creates.length
  await assert.rejects(live(start, { ...p.options, discoverModels: async () => { throw Error('not available') } }), /not available/)
  await assert.rejects(live({ ...start, action: 'run' }, p.options), /fixture/)
  await assert.rejects(live(start, { ...p.options, operatorActive: () => false }), /interactive/)
  assert.equal(p.f.creates.length, before); assert.equal(p.calls.length, 0)
  let send
  registerControls({ registerCommand(_, cmd) { send = cmd.handler } }, () => assert.fail('headless coding'))
  const errors = [], ui = { notify: m => errors.push(m), confirm: async () => true }
  await send('code daily task', { mode: 'rpc', hasUI: true, ui })
  assert.match(errors[0], /interactive/)
})

for (const failed of [false, true]) test(`no automatic or explicit integration after ${failed ? 'failed protected checks' : 'model rejection'}`, async t => {
  const p = await connected(t)
  if (failed) p.flags.failed = true
  else p.answers[2] = 'REJECT'
  const done = await live(start, p.options)
  assert.equal(done.warning, true); assert.equal(done.observation, undefined)
  assert.match(done.summary, failed ? /checks did not pass/ : /verifier rejected/)
  const target = p.target
  assert.equal((await live({ action: 'status', target }, p.options)).observation.checkpoint, undefined)
  await assert.rejects(sync({ action: 'diff', target }, p.options), failed ? /retry checks failed/ : /approval/)
  await assert.rejects(sync({ action: 'merge', target }, p.options), /No pending review/)
  assert.equal(p.calls.length, 3); p.untouched()
})

test('sandbox preflight refuses swapped models, crossing job roles and unknown tools', () => {
  const coding = { models, file, contract: 'retry', source: digest(original) }
  assert.ok(validCoding(coding))
  assert.equal(validCoding({ ...coding, models: { ...models, verifier: models.main } }), false)
  assert.equal(validCoding({ ...coding, file: '../retry.mjs' }), false)
  const control = codingControl(coding, { accepted: true, execution: 'running' }, () => {})
  const registered = roles.map(role => route(coding, role))
  const commands = [{ name: 'fabric' }, { name: 'skill:fabric-exec' }]
  control.preflight(registered, commands)
  assert.throws(() => control.preflight(registered.slice(1), commands))
  assert.throws(() => control.preflight(registered, [...commands, { name: 'unknown' }]))
  assert.throws(() => control.event({ type: 'piib_inference', id: randomUUID(), role: 'implementer', model: models.main, digest: coding.source }))
})
