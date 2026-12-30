// Run only as root in a fresh, network-disconnected clone of a trusted build.
// This is a synthetic client of the installed entry, not a provider approval.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [, , trial, expectedRelease] = process.argv
const node = process.execPath, root = '/opt/pi-instabox', entry = root + '/app/remote/entry.mjs'
assert.ok(process.env.PIIB_TEST_SYSTEMD === 'disposable-worker' && process.platform === 'linux' &&
  process.getuid() === 0 && node === realpathSync(root + '/runtime/node_modules/.bin/node') &&
  !existsSync('/run/piib-worker-57193') && ['normal', 'cancel', 'crash'].includes(trial) &&
  /^[a-f0-9]{64}$/.test(expectedRelease), 'Requires an isolated, unused Linux clone, trial name and expected release digest.')
process.umask(0o077)
const jobId = randomUUID(), home = '/var/lib/pi-instabox/' + jobId, upload = '/data/home/.piib/' + jobId
const options = { env: { PATH: '/usr/bin:/bin', HOME: '/root' }, timeout: 20_000 }
const call = body => JSON.parse(execFileSync(node, [entry, 'request', jobId], { ...options, input: JSON.stringify(body) }))
const { releaseDigest } = call({ kind: 'hello' })
assert.equal(releaseDigest, expectedRelease)
const { digest, publish } = await import('/opt/pi-instabox/app/storage.js')
const { envelope } = await import('/opt/pi-instabox/app/protocol.js')
const { manifestTree } = await import('/opt/pi-instabox/app/workspace.js')
const { packInput, unpackInput } = await import('/opt/pi-instabox/app/transfer.js')
const tmp = mkdtempSync('/var/lib/piib-fixture-'), fixture = join(tmp, 'fixture')
mkdirSync(fixture)
mkdirSync(upload, { recursive: true })
writeFileSync(join(fixture, 'sample.txt'), 'synthetic fixture\n')
const manifest = await manifestTree(fixture)
const archive = await packInput(fixture, manifest, join(upload, 'input.bin'))
const { input, binding } = envelope({ jobId, task: 'Test the isolated fixture.', machineId: 'm_localfixture',
  tag: '0123456789abcdef', profileDigest: digest('fixture'), imageDigest: digest('local-only-image'),
  inputDigest: manifest.digest, archive, deadline: Date.now() + 180_000, releaseDigest })
publish(join(upload, 'input.json'), input)
assert.equal(call({ kind: 'stage', binding }).staged, binding.envelopeDigest)
console.log('Staged', trial, jobId, releaseDigest)
const owner = spawn(node, [entry, 'start', jobId], { ...options, timeout: 260_000, stdio: 'inherit' })
const done = once(owner, 'exit')
// Every read uses a fresh process, never the owner's pipes or in-memory state.
const view = (after = 0) => call({ kind: 'view', binding, after })
function send(revision, action, id = randomUUID()) {
  assert.equal(call({ kind: 'control', binding, revision, action, id }).submitted, id)
  return id
}
async function waitFor(condition) {
  const cutoff = performance.now() + 80_000
  while (performance.now() < cutoff) {
    const { state } = view()
    if (state && condition(state)) return state
    if (state?.guard) throw Error(`Unexpected terminal state: ${state.execution}/${state.guard}`)
    await delay(250)
  }
  throw Error('Timed out waiting for the packaged worker.')
}
const q = await waitFor(s => s.execution === 'waiting' && s.decision)
assert.equal(q.accepted?.sessionId, binding.sessionId)
assert.equal(q.accepted.disposition, 'started')
assert.equal(q.accepted.epoch, binding.epoch)
assert.equal(q.accepted.attempt, 1)
const cg = '/sys/fs/cgroup/system.slice/piib-' + jobId + '-' + binding.epoch + '.service'
const pids = readFileSync(cg + '/cgroup.procs', 'utf8').trim().split('\n')
assert.ok(pids.length >= 2)
console.log('Accepted', q.sessionId, pids.length, 'service processes')
if (trial === 'crash') {
  assert.ok(Number.isSafeInteger(q.pid) && q.pid > 1)
  assert.equal(realpathSync(`/proc/${q.pid}/cwd`), home)
  assert.equal(readFileSync(`/proc/${q.pid}/cmdline`, 'utf8').split('\0')[1], root + '/app/remote/main.mjs')
  process.kill(q.pid, 'SIGKILL')
} else {
  const action = { kind: 'steer', text: 'Also cover another event.' }
  const id = send(q.revision, action)
  send(q.revision, action, id)
  const queued = await waitFor(s => s.commands.some(c => c.id === id && c.status === 'queued'))
  assert.equal(queued.decision.id, q.decision.id)
  if (trial === 'cancel') send(queued.revision, { kind: 'cancel' })
  else {
    const answer = { kind: 'answer', decisionId: q.decision.id, confirmed: true }
    const stale = send(q.revision, answer)
    const next = await waitFor(s => s.commands.some(c => c.id === stale && c.status === 'rejected'))
    assert.equal(next.decision.id, q.decision.id)
    send(next.revision, answer)
  }
}
assert.deepEqual(await done, [trial === 'crash' ? 1 : 0, null])
const { state, result } = view()
assert.equal(state.guard, trial === 'crash' ? 'interrupted' : 'exited')
assert.equal(state.execution, { normal: 'settled', cancel: 'cancelled', crash: 'interrupted' }[trial])
assert.equal(state.events.filter(e => e.type === 'prompt-started').length, 1)
assert.deepEqual(view(q.revision).state.events, state.events.slice(q.revision))
assert.deepEqual(state.accepted, q.accepted)
if (trial === 'crash') assert.equal(JSON.parse(readFileSync(home + '/guard.json')).signal, 'SIGKILL')
if (trial === 'cancel') {
  assert.deepEqual(state.commands.map(c => c.status), ['cleared', 'cancelled'])
  assert.ok(state.commands[1].queueCleared && state.commands[1].abortAck)
}
if (trial === 'normal') assert.deepEqual(state.commands.map(c => c.status), ['delivered', 'rejected', 'observed'])
if (existsSync(cg + '/cgroup.events')) assert.match(readFileSync(cg + '/cgroup.events', 'utf8'), /^populated 0$/m)
for (const pid of pids) {
  try { assert.match(readFileSync(`/proc/${pid}/status`, 'utf8'), /^State:\s+Z/m) }
  catch (e) { if (e.code !== 'ENOENT') throw e }
}
assert.equal(result.partial, trial !== 'normal')
assert.equal(result.envelopeDigest, binding.envelopeDigest)
assert.equal(result.inputDigest, manifest.digest)
const chunk = call({ kind: 'chunk', binding, offset: 0, digest: result.digest })
const bytes = Buffer.from(chunk.data, 'base64')
assert.equal(digest(bytes), result.digest)
const file = join(tmp, 'review.bin'), review = join(tmp, 'review')
writeFileSync(file, bytes, { flag: 'wx' })
await unpackInput(file, { digest: result.digest, size: result.size, inputDigest: result.candidateDigest }, review)
assert.equal(readFileSync(join(review, 'sample.txt'), 'utf8'), 'synthetic fixture\n')
const marker = join(review, 'instabox-diagnostic.txt')
assert.equal(existsSync(marker), trial === 'normal')
if (trial === 'normal') assert.equal(readFileSync(marker, 'utf8'), 'InstaBox diagnostic approved once.\n')
console.log('PASS', trial, state.execution, state.guard, 'empty cgroup, verified archive, partial:', result.partial)
