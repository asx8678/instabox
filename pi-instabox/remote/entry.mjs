// Fixed, builder-installed entry. Invoked via sudo on a dedicated Linux VM.
// No shell, module or path supplied in a request is ever executed.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createRpc } from './rpc.mjs'
import { codingControl } from './coding-control.mjs'
import { allowed, roles, route } from './coding-contract.mjs'
import { original, candidate } from './retry.mjs'
import { join } from 'node:path'
import { claimJob, readEnvelope, viewJob } from '../jobs.js'
import { digest, publish } from '../storage.js'
import { idFields, packageResult, request, stage, uuid } from '../protocol.js'
import { launchContained, releaseContained, stopContained } from './containment.mjs'
import { probeProjectTests, runProjectTests } from './project-tests.mjs'
import { supervise } from './guard.mjs'
import { checkpoint } from './checkpoint.mjs'

const root = '/opt/pi-instabox', jobs = '/var/lib/pi-instabox'
const entry = join(root, 'app/remote/entry.mjs')
const env = { PATH: '/usr/bin:/bin', HOME: '/root', LANG: 'C.UTF-8' }
function check(value) { if (!value) throw Error('Unsupported managed worker.') }
function protectedPath(path) {
  const st = lstatSync(path)
  check(!st.isSymbolicLink() && st.uid === 0 && !(st.mode & 0o022) && realpathSync(path) === path)
}
function checkRelease() {
  check(process.platform === 'linux' && process.getuid() === 0 && import.meta.filename === entry &&
    process.execPath.startsWith(root + '/runtime/') && existsSync('/run/systemd/system') &&
    existsSync('/sys/fs/cgroup/cgroup.controllers'))
  for (const path of [root, root + '/app', root + '/runtime', root + '/SHA256SUMS', process.execPath, jobs]) protectedPath(path)
  const checked = spawnSync('/usr/bin/sha256sum', ['--check', '--strict', '--quiet', 'SHA256SUMS'],
    { cwd: root, env, timeout: 5000, stdio: 'ignore' })
  check(checked.status === 0)
  return digest(readFileSync(join(root, 'SHA256SUMS')))
}
async function stdin() {
  const parts = []
  let n = 0
  for await (const bytes of process.stdin) {
    check((n += bytes.length) <= 128 * 1024)
    parts.push(bytes)
  }
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(parts)))
}
// Disposable, isolated services on the promotion clone. Synthetic replies
// exercise the actual Fabric processes without provider credentials or spend.
async function diagnose(releaseDigest) {
  const jobId = randomUUID(), epoch = randomUUID(), sessionId = randomUUID()
  const dir = join(jobs, jobId), work = join(dir, 'work')
  for (const path of [dir, work, join(work, 'repo')]) mkdirSync(path, { mode: 0o700 })
  const coding = { file: 'retry.mjs', source: digest(original), contract: 'retry',
    models: { main: allowed[0], implementer: allowed[0], verifier: allowed[1] } }
  const file = join(work, 'repo', coding.file)
  writeFileSync(file, original, { flag: 'wx', mode: 0o600 })
  publish(join(work, 'session.json'), { sessionId, coding })
  const service = await launchContained({ jobId, epoch, deadline: Date.now() + 120_000,
    runtime: join(root, 'runtime'), work })
  const expected = candidate('eventKey === previousKey && previousId !== null ? previousId : nextId')
  const answers = ['Check retry semantics.', expected, 'APPROVE']
  const done = Promise.withResolvers(), local = { execution: 'running', accepted: true }
  const pilot = codingControl(coding, local, (_, changes) => Object.assign(local, changes))
  let count = 0, phase = 'start'
  const timer = setTimeout(() => done.resolve(false), 100_000)
  const rpc = createRpc(service.child, {
    onEvent(e) {
      if (e.type === 'agent_settled') return done.resolve(e.aborted === false)
      if (!e.type?.startsWith('piib_')) return
      if (e.type === 'piib_error') phase = 'step-' + (Number.isInteger(e.step) ? e.step : 0)
      pilot.event(e)
      if (e.type === 'piib_inference') {
        phase = roles[count]
        const command = { kind: 'model', decisionId: e.id, text: answers[count++] }
        pilot.answer({ command, receipt: {}, update: (_, changes) => Object.assign(local, changes) }, rpc)
          .catch(() => done.resolve(false))
      }
    }, onError() { done.resolve(false) }, timeoutMs: 30_000,
  })
  const ask = (type, fields) => rpc.request({ type, id: randomUUID(), ...fields })
  try {
    await service.ready()
    phase = 'models'
    const { models } = await ask('get_available_models')
    const { commands } = await ask('get_commands')
    pilot.preflight(models, commands)
    const state = await ask('get_state'), model = route(coding, 'main')
    check(state.sessionId === sessionId && state.model.provider === model.provider && state.model.id === model.id &&
      state.messageCount === 0 && state.isStreaming === false)
    phase = 'prompt'
    check((await ask('prompt', { message: 'Check the disposable retry fixture.' })).disposition === 'started')
    check(await done.promise && count === 3 && local.review?.tests?.passed && local.review.tests.cases === 144 &&
      local.review.digest === digest(expected) && local.review.verdict === 'APPROVE')
  } catch (err) {
    process.stderr.write('PIIB_CLONE_STAGE ' + phase + '\n')
    throw err
  } finally {
    clearTimeout(timer)
    rpc.close()
    check(await service.stop() && await service.quiescent())
  }
  check(realpathSync(file) === file && lstatSync(file).isFile() && lstatSync(file).size === Buffer.byteLength(expected) &&
    readFileSync(file, 'utf8') === expected)
  check(await releaseContained({ jobId, epoch }))
  // Exercise a second and third UID claim, real Node test execution and
  // negative control before promoting any image containing this runner.
  await probeProjectTests(dir, jobId)
  return { isolated: releaseDigest }
}
// Reopening a stale journal after loss of both owner and guard must not
// resurrect an Accepted status. PID reuse alone is not liveness evidence.
function lifetime(pid) {
  check(Number.isSafeInteger(pid) && pid > 1)
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  check(['R', 'S', 'D'].includes(fields[0]) && /^\d+$/.test(fields[19]))
  return { parent: Number(fields[1]), ticks: fields[19], boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() }
}
function testing(dir, state) {
  if (state.execution !== 'settled' || !existsSync(join(dir, 'coding-guard.json'))) return false
  try {
    const owner = JSON.parse(readFileSync(join(dir, 'supervisor.json')))
    const current = lifetime(owner.pid)
    return current.boot === owner.boot && current.ticks === owner.ticks &&
      realpathSync(`/proc/${owner.pid}/cwd`) === dir && Date.now() < state.deadline
  } catch { return false }
}
function liveOwner(dir, pid) {
  try {
    const owner = JSON.parse(readFileSync(join(dir, 'supervisor.json')))
    const current = lifetime(owner.pid)
    return current.boot === owner.boot && current.ticks === owner.ticks && lifetime(pid).parent === owner.pid &&
      realpathSync(`/proc/${pid}/cwd`) === dir
  } catch { return false }
}
async function run() {
  process.umask(0o077)
  const [, , verb, jobId] = process.argv
  const releaseDigest = checkRelease()
  if (verb === 'check') return
  if (verb === 'diagnose') return diagnose(releaseDigest)
  check(process.argv.length === 4 && uuid(jobId))
  const dir = join(jobs, jobId)
  if (verb === 'request') {
    const body = await stdin()
    if (body.kind === 'hello') return { version: 1, releaseDigest, now: Date.now() }
    if (body.kind === 'stage') return stage(dir, join('/data/home/.piib', jobId), jobId, body.binding, releaseDigest)
    if (body.kind === 'checkpoint') return checkpoint(dir, jobId, body, releaseDigest, liveOwner)
    if (body.kind === 'control') {
      const { state } = request(dir, jobId, { kind: 'view', binding: body.binding })
      check(state && !state.guard && liveOwner(dir, state.pid))
    }
    const result = request(dir, jobId, body)
    if (result.state && !result.state.guard && !liveOwner(dir, result.state.pid) && !testing(dir, result.state))
      result.state.execution = 'unknown'
    return result
  }
  const { staged } = JSON.parse(readFileSync(join(dir, 'staged.json')))
  const input = readEnvelope(dir, staged)
  check(input.jobId === jobId && input.mode === 'managed' && input.releaseDigest === releaseDigest)
  if (verb === 'package') return packageResult(dir)
  // Only this protected owner and controller receive the fixed proxy
  // placeholder. systemd workloads start via env -i on private loopback.
  const managerEnv = { ...env }
  if (input.coding?.autonomous) {
    check(process.env.PIIB_DEEPSEEK && !input.workspace && !input.coding.warm)
    managerEnv.PIIB_DEEPSEEK = process.env.PIIB_DEEPSEEK
    managerEnv.NODE_USE_SYSTEM_CA = '1'
  }
  if (verb === 'start') {
    // The service owner holds the kernel lock through stop and packaging. The
    // durable claim below is independent: losing the lock cannot enable replay.
    const child = spawnSync('/usr/bin/flock', ['-n', '-E', '73', '-F', dir, process.execPath, entry, 'own', jobId],
      { cwd: dir, env: managerEnv, stdio: 'ignore' })
    if (child.status === 73) return // a matching start owns the attempt
    check(child.status === 0)
    return
  }
  check(verb === 'own' && process.cwd() === dir)
  if (!claimJob(dir, staged)) return
  publish(join(dir, 'supervisor.json'), { pid: process.pid, ...lifetime(process.pid) })
  const binding = Object.fromEntries(idFields.map(key => [key, input[key]]))
  binding.envelopeDigest = staged
  const project = input.coding?.contract === 'project'
  const report = await supervise({
    entry: join(import.meta.dirname, 'main.mjs'), cwd: dir,
    env: { ...managerEnv, PIIB_EXPECTED: staged, PIIB_MANAGED: '1' }, deadline: input.deadline,
    binding, reportPath: join(dir, project ? 'coding-guard.json' : 'guard.json'), stopWorkload: () => stopContained(binding),
  })
  if (project) {
    // The intermediate report is private: no observer may infer that tests
    // have drained, or that packaging is safe, from the coding stop alone.
    const released = report.state !== 'stop-unconfirmed' && await releaseContained(binding)
    if (report.state === 'exited') {
      try {
        check(released)
        const state = viewJob(dir, binding)
        if (input.coding.tests.length && state.execution === 'settled' && state.review?.verdict === 'APPROVE') {
          report.projectTests = await runProjectTests({ dir, input, binding })
          check(report.projectTests.drained === true)
        }
      } catch { report.state = 'stop-unconfirmed' }
    }
    report.reportedAt = Date.now()
    publish(join(dir, 'guard.json'), report)
  }
  const timeout = Math.min(60_000, input.deadline + 15 * 60_000 - Date.now())
  if (report.state !== 'stop-unconfirmed' && timeout > 0) {
    const result = spawnSync(process.execPath, [entry, 'package', jobId],
      { cwd: dir, env, timeout, killSignal: 'SIGKILL', stdio: 'ignore' })
    if (result.status !== 0) publish(join(dir, 'result.json'), { unavailable: true })
  }
  if (report.state !== 'exited') process.exitCode = 1
}
try {
  const result = await run()
  if (result !== undefined) process.stdout.write(JSON.stringify(result) + '\n')
} catch { process.stderr.write('Managed worker request failed.\n'); process.exitCode = 1 }
