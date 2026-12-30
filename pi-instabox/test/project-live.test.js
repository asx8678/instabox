import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { parse } from '../index.js'
import { live } from '../live.js'
import { sync } from '../sync.js'
import { claimJob, openJournal } from '../jobs.js'
import { request, packageResult, stage } from '../protocol.js'
import { releaseDigest } from '../release.js'
import { codingControl } from '../remote/coding-control.mjs'
import { roles } from '../remote/coding-contract.mjs'
import { decodeProject, projectReplacement, readProject } from '../remote/project.mjs'
import { digest, publish } from '../storage.js'
import { fixture, scope } from './fixtures/cloud.mjs'
import { scopeKey } from '../registry.js'
import { approvedWarmProject, codingReview } from '../coding-review.js'

// Only replace the second systemd service in this test process. Run the real
// privileged staging, manifest comparisons, receipts and client review code.
async function supervisor() {
  const hook = registerHooks({ resolve(name, ctx, next) {
    if (name === './containment.mjs' && ctx.parentURL === new URL('../remote/project-tests.mjs', import.meta.url).href)
      return { url: new URL('fixtures/test-service.mjs', import.meta.url).href, shortCircuit: true }
    return next(name, ctx)
  } })
  try { return (await import('../remote/project-tests.mjs')).runProjectTests }
  finally { hook.deregister() }
}

test('project CLI flags cannot leak from the task or turn a retry into a test job', () => {
  assert.deepEqual(parse('code daily --warm --test Fix sum'),
    { action: 'code', target: 'daily', test: true, warm: true, text: 'Fix sum' })
  assert.deepEqual(parse('code daily --test --warm'), { action: 'code', target: 'daily', test: true, warm: true })
  assert.equal(parse('code daily Document --test').test, undefined)
  for (const flags of ['--test --test go', '--warm --retry-pilot', '--test-command npm'])
    assert.throws(() => parse('code daily ' + flags))
})

test('fresh files on a resumed coding VM, immutable prior output, and failed tests cannot stage or recycle', async t => {
  const runProjectTests = await supervisor()
  const f = fixture(t), home = realpathSync(f.home), repo = join(home, 'repo'), upload = join(home, 'upload')
  const { promoted } = await f.promote(await f.build())
  for (const path of [join(home, 'profiles'), repo, join(repo, 'src'), upload]) mkdirSync(path, { mode: 0o700 })
  const profile = JSON.parse(readFileSync(new URL('fixtures/connected.json', import.meta.url)))
  Object.assign(profile, { name: 'daily', snapshotId: promoted.id, imageDigest: promoted.digest })
  publish(join(home, 'profiles/daily.json'), profile)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@invalid', ...args], {
    cwd: repo, env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const locked = 'sum.test.mjs', source = 'src/add.mjs', label = 'src/label.mjs'
  const write = (path, text) => writeFileSync(join(repo, path), text)
  git('init', '-q', '--template=')
  write(source, 'export const add = (x,y) => x-y\n')
  write(label, 'export const label = "old"\n')
  write(locked, 'import test from "node:test"; test("sum", () => {})\n')
  git('add', '.'); git('commit', '-qm', 'base')
  const index = readFileSync(join(repo, '.git/index')), jobs = [], prompts = [], approvals = []
  let binding, dir, journal, controller, answers, original, candidate
  function ask(index) {
    const role = roles[index]
    controller.event({ type: 'piib_inference', id: randomUUID(), role, model: profile.roles[role].model,
      digest: digest(index === 2 ? candidate : original), ...(index === 2 && { implementation: 'implementation-1' }) })
  }
  async function run(args, options) {
    if (args[0] === 'push') {
      const local = args.find(s => s.startsWith(home + '/')), remote = args.find(s => s.startsWith('/data/home/'))
      copyFileSync(local, join(upload, basename(local)))
      return { id: args[1], local, remote, kind: 'file', files: 1, compressedBytes: readFileSync(local).length }
    }
    if (args[0] !== 'exec') return f.run(args, options)
    const target = args.at(-1), path = join(home, target)
    if (args.includes('--background')) {
      const input = claimJob(path, binding.envelopeDigest), { coding } = input
      assert.deepEqual(coding.tests, [locked]); assert.equal(coding.warm, true)
      assert.equal(target, binding.jobId); jobs.push(input); dir = path
      journal = openJournal(dir, binding.envelopeDigest)
      const { attempt, epoch, sessionId } = binding, rpcId = randomUUID()
      journal.record('accepted', { execution: 'running', rpcId, accepted: { attempt, epoch, sessionId, rpcId,
        disposition: 'started', at: Date.now() } })
      controller = codingControl(coding, journal.state, journal.record)
      original = readProject(join(dir, 'work/repo'), coding.files)
      const changes = [{ path: source, text: 'export const add = (x,y) => x+y\n' },
        { path: label, text: jobs.length === 1 ? 'export const label = "sum"\n' : 'export const label = "fail"\n' }]
      candidate = projectReplacement(coding, original, JSON.stringify(changes))
      answers = ['Fix both files.', JSON.stringify(changes), 'APPROVE']
      ask(0)
      return { jobId: 'test1234', pid: 123 }
    }
    const body = JSON.parse(options.input)
    let value
    if (body.kind === 'hello') value = { version: 1, releaseDigest: releaseDigest(), now: Date.now() }
    else if (body.kind === 'stage') {
      binding = body.binding
      value = await stage(path, upload, target, binding, releaseDigest())
    } else {
      value = request(path, target, body)
      if (body.kind === 'control') {
        const index = journal.state.commands.length
        await controller.answer(journal.nextCommand(), { async send(msg) {
          assert.equal(msg.text, index === 1 ? candidate : answers[index])
          if (index === 1) for (const row of decodeProject(msg.text, journal.input.coding.files))
            if (row.path !== locked) writeFileSync(join(dir, 'work/repo', row.path), row.text)
        } })
        if (index < 2) ask(index + 1)
        else {
          controller.event({ type: 'piib_result', implementation: 'implementation-1', verifier: 'verifier-1',
            digest: digest(candidate), verdict: 'APPROVE', tests: null })
          journal.record('settled', { execution: 'settled' })
          const projectTests = await runProjectTests({ dir, input: journal.input, binding })
          assert.equal(projectTests.passed, jobs.length === 1); assert.equal(projectTests.drained, true)
          publish(join(dir, 'guard.json'), { state: 'exited', binding, pid: process.pid,
            reportedAt: Date.now(), deadline: journal.input.deadline, projectTests })
          await packageResult(dir)
        }
      }
    }
    return { exitCode: 0, truncated: false, timedOut: false, stderr: '', stdout: JSON.stringify(value) }
  }
  run.scope = f.run.scope
  const options = { repo, home, run, confirm: async text => { approvals.push(text); return true },
    discoverModels: async () => {}, infer: async (model, prompt) => {
      prompts.push(prompt)
      return { text: answers[(prompts.length - 1) % 3], model, usage: { input: 11, output: 20, cost: null } }
    } }
  const task = parse('code daily --test --warm Fix addition')
  const first = await live(task, options)
  assert.equal(first.observation.checkpoint.kind, 'sealed')
  const local = join(home, 'jobs', scopeKey(scope), first.target), copy = join(dir, 'test-work/repo')
  const ctx = { dir: local, input: jobs[0], binding, preview: JSON.parse(readFileSync(join(local, 'preview.json'))) }
  const snapshot = { sealed: true, ...request(dir, first.target, { kind: 'view', binding }) }
  // Independently reject even an internally consistent wire digest in the
  // manifest slot. A reviewed model reply isn't a receipt for running tests.
  assert.equal(approvedWarmProject(ctx, snapshot.state, snapshot.result), true)
  const forged = structuredClone(snapshot)
  forged.state.projectTests.candidateDigest = forged.result.candidateDigest = digest('unreviewed')
  assert.equal(approvedWarmProject(ctx, forged.state, forged.result), false)
  const swapped = structuredClone(snapshot)
  swapped.state.projectTests.candidateDigest = snapshot.state.review.digest
  assert.equal(approvedWarmProject(ctx, swapped.state, swapped.result), false)
  await assert.rejects(codingReview(ctx, swapped, copy), /project test evidence/)
  writeFileSync(join(copy, 'extra.js'), 'extra')
  await assert.rejects(codingReview(ctx, snapshot, copy), /mismatched coding evidence/)
  unlinkSync(join(copy, 'extra.js'))
  chmodSync(join(copy, source), 0o755)
  await assert.rejects(codingReview(ctx, snapshot, copy), /Invalid coding project|mismatched coding evidence/)
  chmodSync(join(copy, source), 0o600)
  assert.equal((await codingReview(ctx, snapshot, copy)).projectTests.passed, true)
  const entry = f.db().machines[0], vm = f.machines.get(entry.id)
  assert.equal(entry.codingReady, true)
  write(label, 'export const label = "fresh_local_edit"\n')
  Object.assign(vm, { state: 'suspended', runtime: { ready: false } })
  const second = await live(task, options)
  assert.equal(second.warning, true); assert.equal(second.observation, undefined)
  assert.match(second.summary, /tests failed/)
  assert.equal(jobs.length, 2); assert.equal(f.flags.resumes, 1); assert.equal(prompts.length, 6)
  assert.match(prompts[3], /fresh_local_edit/); assert.match(approvals[1], /resume and reuse/)
  assert.equal(jobs[0].machineId, jobs[1].machineId)
  for (const key of ['jobId', 'epoch', 'sessionId', 'inputDigest']) assert.notEqual(jobs[0][key], jobs[1][key])
  assert.equal(f.db().machines[0].codingReady, false)
  await assert.rejects(sync({ action: 'diff', target: second.target }, options), /project test evidence/)
  await assert.rejects(live(task, options), /unsealed/)
  const prior = await sync({ action: 'diff', target: first.target }, options)
  assert.deepEqual(prior.coding.projectTests.files, [locked]); assert.equal(prior.coding.projectTests.passed, true)
  assert.match(readFileSync(join(prior.worktree, source), 'utf8'), /x\+y/)
  assert.match(readFileSync(join(repo, source), 'utf8'), /x-y/)
  assert.deepEqual(readFileSync(join(repo, '.git/index')), index)
  assert.deepEqual(f.db().machines[0].codingHistory, jobs.map(j => j.jobId))
})
