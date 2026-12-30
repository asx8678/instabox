import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { claimJob, isTaskText, openJournal, stageJob, submit, viewJob } from '../jobs.js'
import { supervise } from '../remote/guard.mjs'
import { digest, publish } from '../storage.js'
import { startFixture } from './fixtures/loopback.mjs'

const fixture = (file) => join(import.meta.dirname, 'fixtures', file)
const prompt = 'Fix retries so a timeout reuses the same event ID.'
const steer = 'Also cover a second, genuinely new event.'
const read = (path) => JSON.parse(readFileSync(path))

function job(t, scenario = 'normal', port, workspace = false) {
  const root = mkdtempSync(join(tmpdir(), 'piib-job-'))
  const dir = join(root, 'vm')
  const pointer = join(root, 'mac.json')
  const binding = stageJob(dir, prompt, { port, workspace, lifetimeMs: workspace ? 90_000 : port ? 45_000 : 15_000 })
  publish(pointer, { binding, after: 0 })
  const supervisors = []
  function launch() {
    const handle = spawn(process.execPath, [fixture('launch.mjs'), dir, binding.envelopeDigest], {
      env: { PATH: process.env.PATH, PIIB_SCENARIO: scenario, PI_BIN: process.env.PI_BIN },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    const done = once(handle, 'exit').then(([code]) => code)
    supervisors.push({ handle, done })
    return done
  }
  t.after(async () => {
    for (const { handle, done } of supervisors) {
      if (handle.exitCode === null && !handle.signalCode) handle.kill('SIGTERM')
      await done
    }
    rmSync(root, { recursive: true, force: true })
  })
  const view = () => viewJob(dir, binding)
  async function waitFor(check) {
    const limit = Date.now() + (port ? 25_000 : 6_000)
    do {
      const snapshot = view()
      if (snapshot && check(snapshot)) return snapshot
      if (snapshot?.guard) break
      await delay(20)
    } while (Date.now() < limit)
    assert.fail('Unexpected job snapshot: ' + JSON.stringify(view()))
  }
  async function attach(action = null, crash = false) {
    const call = promisify(execFile)(process.execPath, [fixture('viewer.mjs'), dir, pointer], {
      timeout: 5000, env: { PATH: '', PIIB_VIEWER_CRASH: crash ? '1' : '' },
    })
    call.child.stdin.end(JSON.stringify(action))
    return JSON.parse((await call).stdout)
  }
  const log = () => readFileSync(join(dir, 'work/rpc.log'), 'utf8').trim().split('\n').map(JSON.parse)
  const killGuard = () => supervisors[0].handle.kill('SIGKILL')
  return { dir, pointer, binding, launch, attach, view, waitFor, log, killGuard }
}

async function disconnect(t, port) {
  const j = job(t, 'early', port)
  const exited = j.launch()
  const waiting = await j.waitFor((s) => s.execution === 'waiting')
  const first = await j.attach()
  assert.deepEqual(read(j.pointer).accepted, waiting.accepted)
  assert.equal(waiting.events.filter((e) => e.type === 'accepted').length, 1)
  assert.equal(waiting.decision.expires, waiting.deadline)
  // The first process is gone, not merely an unsubscribed event listener.
  assert.throws(() => process.kill(first.viewer, 0), { code: 'ESRCH' })
  process.kill(waiting.mainPid, 0)
  assert.equal(await j.launch(), 0) // matching duplicate: no new controller
  assert.deepEqual(j.view(), waiting)
  const again = await j.attach({ kind: 'steer', text: steer })
  assert.notEqual(again.viewer, first.viewer)
  assert.deepEqual(again.snapshot.events, [])
  assert.deepEqual(again.snapshot.decision, waiting.decision)
  const queued = await j.waitFor((s) => s.commands[0]?.status === 'queued')
  assert.equal(queued.execution, 'waiting')
  const answer = await j.attach({ kind: 'answer', decisionId: waiting.decision.id, confirmed: true })
  assert.equal(answer.snapshot.events[0].seq, waiting.revision + 1)
  assert.equal(await exited, 0)
  const { snapshot } = await j.attach()
  for (const field of ['sessionId', 'sessionFile', 'jobId', 'attempt', 'epoch', 'pid', 'mainPid'])
    assert.equal(snapshot[field], waiting[field])
  assert.equal(snapshot.execution, 'settled', JSON.stringify(snapshot))
  assert.equal(snapshot.guard, 'exited')
  assert.deepEqual(snapshot.commands.map((c) => [c.id, c.status]), [
    [again.commandId, 'delivered'], [answer.commandId, 'observed'],
  ])
  assert.equal(snapshot.decision, null)
  assert.equal(snapshot.diagnostic, true)
  assert.equal(snapshot.verified, undefined)
  assert.ok(!JSON.stringify(j.view()).includes(prompt) && !JSON.stringify(j.view()).includes(steer))
  assert.throws(() => submit(j.dir, j.binding, snapshot.revision, { kind: 'steer', text: steer }), /not open/)
  return j
}

test('disconnect during a decision, reattach, steer and answer once on the original pipe', async (t) => {
  const j = await disconnect(t)
  assert.deepEqual(j.log().filter((r) => r.type === 'prompt').map((r) => r.message), [prompt])
  assert.deepEqual(j.log().filter((r) => r.type === 'steer').map((r) => r.message), [steer])
  assert.equal(j.log().filter((r) => r.type === 'extension_ui_response').length, 1)
})

if (process.env.PI_BIN) test('installed Pi RPC survives a fresh viewer with loopback inference only', async (t) => {
  const server = await startFixture()
  t.after(() => server.close())
  const j = await disconnect(t, server.port)
  const messages = readFileSync(j.view().sessionFile, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(messages[0].id, j.binding.sessionId)
  assert.deepEqual(messages.filter((e) => e.message?.role === 'user').map((e) => e.message.content[0].text), [prompt, steer])
  assert.equal(server.requests.length, 2)
  assert.deepEqual(server.requests[0].tools.map((tool) => tool.function.name), ['fixture_pause'])
  assert.match(JSON.stringify(server.requests[1].messages), /piib:confirmed/)
  assert.ok(JSON.stringify(server.requests[1].messages).includes(steer))
})

const follow = { kind: 'continue', text: 'Check the new behavior against the original task.' }
const close = { kind: 'close' }

async function workspace(t, scenario = 'normal', port) {
  const j = job(t, scenario, port, true)
  const exited = j.launch()
  const first = await j.waitFor(s => s.execution === 'waiting')
  assert.equal(first.workspace, true)
  for (const action of [follow, close]) assert.throws(() => submit(j.dir, j.binding, first.revision, action), /not open/)
  submit(j.dir, j.binding, first.revision, { kind: 'answer', decisionId: first.decision.id, confirmed: true })
  const idle = await j.waitFor(s => s.execution === 'idle')
  assert.equal(idle.turn, 1)
  assert.equal(idle.commands[0].status, 'observed')
  assert.equal(idle.events.at(-1).type, 'turn-settled')
  assert.ok(Number.isSafeInteger(idle.idleSince) && idle.idleSince >= first.accepted.at)
  return { ...j, first, idle, exited }
}

for (const real of process.env.PI_BIN ? [false, true] : [false]) {
  test(`workspace keeps one ${real ? 'installed' : 'scripted'} Pi, session and deadline through three tasks and close`, async (t) => {
    const server = real ? await startFixture() : null
    if (server) t.after(() => server.close())
    const j = await workspace(t, 'normal', server?.port)
    const { first } = j
    const marker = join(j.dir, 'work', 'checkout-marker')
    writeFileSync(marker, 'unchanged')
    assert.equal(await j.launch(), 0) // duplicate launch cannot replace the idle owner
    const ids = new Set([first.rpcId])
    const texts = [prompt, follow.text, follow.text] // same bytes, distinct intents
    let idle = j.idle
    for (const text of texts.slice(1)) {
      const { commandId } = await j.attach({ kind: 'continue', text })
      const next = await j.waitFor(s => s.execution === 'idle' && s.turn === idle.turn + 1)
      const receipt = next.commands.at(-1)
      assert.equal(receipt.id, commandId)
      assert.equal(receipt.status, 'settled')
      assert.equal(receipt.disposition, 'started')
      assert.equal(receipt.textDigest, digest(text))
      assert.ok(receipt.rpcId && !ids.has(receipt.rpcId))
      ids.add(receipt.rpcId)
      assert.equal(next.events.at(-1).type, 'turn-settled')
      assert.equal(next.events.at(-1).commandId, commandId)
      assert.ok(next.idleSince > idle.idleSince)
      assert.deepEqual(next.accepted, first.accepted)
      for (const field of ['rpcId', 'sessionId', 'sessionFile', 'jobId', 'attempt', 'epoch', 'pid', 'mainPid', 'deadline'])
        assert.equal(next[field], first[field])
      assert.equal(readFileSync(marker, 'utf8'), 'unchanged')
      process.kill(first.mainPid, 0)
      idle = next
    }
    await j.attach(close)
    assert.equal(await j.exited, 0)
    const end = j.view()
    assert.equal(end.execution, 'settled')
    assert.equal(end.guard, 'exited')
    assert.equal(end.commands.at(-1).status, 'closed')
    assert.equal(end.turn, 3)
    assert.equal(end.idleSince, undefined)
    assert.equal(end.events.filter(e => e.type === 'accepted').length, 1)
    assert.equal(end.events.filter(e => e.type === 'turn-settled').length, 3)
    assert.deepEqual(read(j.pointer).accepted, first.accepted)
    assert.throws(() => process.kill(first.mainPid, 0), { code: 'ESRCH' })
    const journal = readFileSync(join(j.dir, 'journal.json'), 'utf8')
    for (const text of [...texts, 'fixture complete']) assert.ok(!journal.includes(text))
    if (server) {
      const session = readFileSync(end.sessionFile, 'utf8').trim().split('\n').map(JSON.parse)
      assert.equal(session[0].id, first.sessionId)
      assert.deepEqual(session.filter(e => e.message?.role === 'user').map(e => e.message.content[0].text), texts)
      assert.equal(server.requests.length, 4)
      assert.match(JSON.stringify(server.requests.at(-1).messages), /piib:confirmed/)
    } else {
      const prompts = j.log().filter(r => r.type === 'prompt')
      assert.deepEqual(prompts.map(r => r.id), [...ids])
      assert.deepEqual(prompts.map(r => r.message), texts)
      assert.equal(j.log().filter(r => r.type === 'extension_ui_response').length, 1)
    }
  })
}

for (const real of process.env.PI_BIN ? [false, true] : [false]) {
  test(`controller death interrupts ${real ? 'installed' : 'simulated'} Pi, kills Main and never replays`, async (t) => {
    const server = real ? await startFixture() : null
    if (server) t.after(() => server.close())
    const j = job(t, 'normal', server?.port)
    const exited = j.launch()
    const waiting = await j.waitFor((s) => s.execution === 'waiting')
    await j.attach()
    process.kill(waiting.pid, 'SIGKILL')
    assert.equal(await exited, 1)
    assert.equal(j.view().execution, 'interrupted')
    assert.throws(() => process.kill(waiting.mainPid, 0), { code: 'ESRCH' })
    assert.equal(await j.launch(), 0)
    const interrupted = (await j.attach()).snapshot
    assert.equal(interrupted.execution, 'interrupted')
    assert.deepEqual(interrupted.events.map((e) => e.type), ['guard-interrupted'])
    assert.deepEqual((await j.attach()).snapshot.events, [])
    if (server) assert.equal(server.requests.length, 1)
    else {
      assert.equal(j.log().filter((r) => r.type === 'prompt').length, 1)
      assert.equal(j.log().filter((r) => r.type === 'extension_ui_response').length, 0)
    }
  })
}

for (const scenario of ['handled', 'queued', 'lost', 'wrong-session']) {
  test('no Accepted or retry on ' + scenario, async (t) => {
    const j = job(t, scenario)
    assert.deepEqual(await Promise.all([j.launch(), j.launch()]), [0, 0])
    assert.equal(j.view().accepted, undefined)
    const states = { handled: 'handled-without-result', queued: 'pending-delivery', lost: 'unknown', 'wrong-session': 'blocked' }
    assert.equal(j.view().execution, states[scenario])
    assert.equal(j.view().disposition, ['queued', 'handled'].includes(scenario) ? scenario : undefined)
    assert.equal(j.log().filter((r) => r.type === 'prompt').length, scenario === 'wrong-session' ? 0 : 1)
  })
}

test('stale and duplicate controls, changed bytes, bad lease, gap and wrong bindings', async (t) => {
  const j = job(t)
  const exited = j.launch()
  const s = await j.waitFor((s) => s.execution === 'waiting')
  for (const field of ['jobId', 'attempt', 'epoch', 'sessionId', 'envelopeDigest'])
    assert.throws(() => viewJob(j.dir, { ...j.binding, [field]: 'other' }), /mismatch/)
  assert.throws(() => viewJob(j.dir, j.binding, s.revision + 1), /gap/)
  const answer = { kind: 'answer', decisionId: s.decision.id, confirmed: false }
  const id = submit(j.dir, j.binding, s.revision - 1, answer)
  await j.waitFor((s) => s.commands[0]?.status === 'rejected')
  assert.equal(submit(j.dir, j.binding, s.revision - 1, answer, id), id)
  assert.throws(() => submit(j.dir, j.binding, s.revision - 1, { ...answer, confirmed: true }, id), /reused/)
  submit(j.dir, { ...j.binding, lease: 'stale' }, j.view().revision, answer)
  await j.waitFor((s) => s.commands[1]?.status === 'rejected')
  submit(j.dir, j.binding, j.view().revision, { ...answer, decisionId: 'stale' })
  await j.waitFor((s) => s.commands[2]?.status === 'rejected')
  const commandId = '8ce53155-230a-40cf-b297-f33c978c0d62'
  publish(join(j.dir, 'inbox', commandId), { ...j.binding, id: commandId, expectedRevision: j.view().revision,
    kind: 'steer', text: '/skill:unexpected' })
  await j.waitFor((s) => s.commands[3]?.status === 'rejected')
  assert.equal(j.log().filter((r) => r.type === 'steer').length, 0)
  const rev = j.view().revision
  assert.throws(() => submit(j.dir, j.binding, rev, { ...answer, images: [] }), /Invalid control/)
  const valid = submit(j.dir, j.binding, rev, answer)
  assert.equal(await exited, 0)
  assert.equal(submit(j.dir, j.binding, rev, answer, valid), valid)
  assert.deepEqual(j.log().filter((r) => r.type === 'extension_ui_response'), [
    { type: 'extension_ui_response', id: s.decision.id, confirmed: false },
  ])
})

test('viewer dies after publishing a command: reconcile the saved ID without redelivery', async (t) => {
  const j = job(t)
  const exited = j.launch()
  const waiting = await j.waitFor((s) => s.execution === 'waiting')
  const action = { kind: 'steer', text: steer }
  await assert.rejects(j.attach(action, true), { code: 17 })
  const { pending, after } = read(j.pointer)
  assert.equal(after, 0)
  assert.equal(pending.expectedRevision, waiting.revision)
  await j.waitFor((s) => s.commands[0]?.status === 'queued')
  const recovered = await j.attach(action)
  assert.equal(recovered.commandId, pending.id)
  assert.equal(recovered.snapshot.events[0].seq, 1)
  await j.attach({ kind: 'answer', decisionId: waiting.decision.id, confirmed: true })
  assert.equal(await exited, 0)
  assert.equal(j.log().filter((line) => line.type === 'steer').length, 1)
  const late = 'af3d72d9-5ebf-41fe-a875-6992630ea407'
  publish(join(j.dir, 'inbox', late), { ...j.binding, ...action, id: late, expectedRevision: waiting.revision })
  assert.deepEqual(j.view().commands.at(-1), { id: late, status: 'unknown' })
})

test('lost owner before the first journal write stays fenced, guard evidence is attempt-bound', (t) => {
  const j = job(t)
  const input = claimJob(j.dir, j.binding.envelopeDigest)
  assert.equal(j.view().execution, 'unknown')
  assert.equal(claimJob(j.dir, j.binding.envelopeDigest), null)
  const { lease: _, ...binding } = j.binding
  const report = { state: 'interrupted', pid: 123, deadline: input.deadline, reportedAt: Date.now(), binding }
  const file = join(j.dir, 'guard.json')
  publish(file, report)
  assert.equal(j.view().execution, 'interrupted')
  publish(file, { ...report, binding: { ...binding, epoch: 'other' } }, true)
  assert.throws(j.view, /Guard identity/)
})

for (const scenario of ['aborted', 'undelivered', 'late-echo', 'stale-stop']) {
  test('agent_settled is insufficient with ' + scenario, async (t) => {
    const j = job(t, scenario)
    const exited = j.launch()
    const s = await j.waitFor((s) => s.execution === 'waiting')
    await j.attach({ kind: 'steer', text: scenario === 'late-echo' ? prompt : steer })
    await j.waitFor((s) => s.commands[0]?.status === 'queued')
    await j.attach({ kind: 'answer', decisionId: s.decision.id, confirmed: true })
    assert.equal(await exited, 0)
    assert.equal(j.view().execution, 'incomplete')
  })
}

test('staged envelope is immutable; command-like tasks fail before staging', (t) => {
  const j = job(t)
  const file = join(j.dir, 'input.json')
  writeFileSync(file, JSON.stringify({ ...read(file), task: 'different' }))
  assert.throws(() => claimJob(j.dir, j.binding.envelopeDigest), /changed/)
  assert.equal(isTaskText('   task\n with "quotes"   '), true)
  for (const task of [' /skill:example', '!cmd', '@attachment', '', '  ', null, 'a'.repeat(16385)]) {
    assert.equal(isTaskText(task), false)
    assert.throws(() => stageJob(join(j.dir, 'invalid'), task), /plain/)
  }
})

const cancel = { kind: 'cancel' }

test('workspace refuses drift, ambiguous dispatch and incomplete turns without replay', { concurrency: 3 }, async t => {
  const cases = {
    'idle-file': 'unknown', 'idle-model': 'unknown', 'idle-stream': 'unknown', 'idle-queue': 'unknown',
    'idle-event': 'unknown', 'next-session': 'unknown', 'next-busy': 'unknown', 'next-lost': 'unknown',
    'next-queued': 'pending-delivery', 'next-handled': 'handled-without-result', 'next-wrong-echo': 'unknown',
    'next-no-echo': 'incomplete', 'next-aborted': 'incomplete',
  }
  await Promise.all(Object.entries(cases).map(([scenario, expected]) => t.test(scenario, async t => {
    const j = await workspace(t, scenario)
    const id = submit(j.dir, j.binding, j.idle.revision, follow)
    assert.equal(await j.exited, 0)
    const end = j.view()
    assert.equal(end.execution, expected)
    assert.equal(end.commands.at(-1).id, id)
    assert.equal(end.commands.at(-1).status, expected)
    assert.equal(end.turn, 1)
    assert.deepEqual(end.accepted, j.first.accepted)
    assert.equal(end.events.filter(e => e.type === 'turn-settled').length, 1)
    assert.equal(submit(j.dir, j.binding, j.idle.revision, follow, id), id)
    assert.throws(() => submit(j.dir, j.binding, end.revision, follow), /not open/)
    const prompts = j.log().filter(r => r.type === 'prompt')
    assert.deepEqual(prompts.map(r => r.message), scenario.startsWith('idle-') ? [prompt] : [prompt, follow.text])
    assert.ok(!JSON.stringify(end).includes(follow.text))
  })))
})

test('workspace guard loss during fast follow-up recheck cannot credit that turn', async t => {
  const j = await workspace(t, 'next-delay')
  submit(j.dir, j.binding, j.idle.revision, follow)
  await j.waitFor(s => s.execution === 'dispatching' && j.log().at(-2)?.type === 'prompt')
  j.killGuard()
  await j.exited
  const end = await j.waitFor(s => s.execution === 'unknown')
  assert.equal(end.turn, 1)
  assert.equal(end.commands.at(-1).status, 'unknown')
  assert.equal(end.idleSince, undefined)
  assert.equal(j.log().filter(r => r.type === 'prompt').length, 2)
  await j.waitFor(() => {
    try { process.kill(end.mainPid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  })
})

for (const active of [false, true]) {
  test(`workspace cancellation while ${active ? 'running another prompt' : 'idle'} clears and stops the same Pi`, async t => {
    const j = await workspace(t, active ? 'next-held' : 'normal')
    let current = j.idle
    if (active) {
      submit(j.dir, j.binding, current.revision, follow)
      current = await j.waitFor(s => s.commands.at(-1)?.status === 'started')
      assert.equal(current.execution, 'running')
      assert.equal(current.idleSince, undefined)
      for (const action of [follow, close]) assert.throws(() => submit(j.dir, j.binding, current.revision, action), /not open/)
    }
    submit(j.dir, j.binding, current.revision, cancel)
    assert.equal(await j.exited, 0)
    const end = j.view()
    assert.equal(end.execution, 'cancelled')
    assert.equal(end.turn, 1)
    assert.equal(end.commands.at(-1).status, 'cancelled')
    if (active) assert.equal(end.commands.at(-2).status, 'unknown')
    assert.deepEqual(j.log().slice(-2).map(r => r.type), ['clear_queue', 'abort'])
    assert.throws(() => process.kill(j.first.mainPid, 0), { code: 'ESRCH' })
  })
}

test('workspace fits all 16 controls and reserved close in the original journal', async t => {
  const j = await workspace(t)
  let idle = j.idle // answer consumed the first ordinary slot
  for (let turn = 2; turn <= 16; turn++) {
    submit(j.dir, j.binding, idle.revision, follow)
    idle = await j.waitFor(s => s.execution === 'idle' && s.turn === turn)
  }
  assert.equal(idle.commands.length, 16)
  assert.throws(() => submit(j.dir, j.binding, idle.revision, follow), /not open|limit/)
  submit(j.dir, j.binding, idle.revision, close)
  assert.equal(await j.exited, 0)
  const end = j.view()
  assert.equal(end.execution, 'settled')
  assert.equal(end.commands.length, 17)
  assert.equal(end.commands.at(-1).status, 'closed')
  assert.ok(end.revision <= 128)
  assert.equal(j.log().filter(r => r.type === 'prompt').length, 16)
})

test('same-revision cancel wins atomically, and an unconfirmed guard vetoes a direct stop receipt', (t) => {
  const j = job(t)
  const input = claimJob(j.dir, j.binding.envelopeDigest)
  const journal = openJournal(j.dir, j.binding.envelopeDigest)
  journal.record('accepted', { execution: 'running' })
  const early = '00000000-0000-0000-0000-000000000000'
  submit(j.dir, j.binding, 1, { kind: 'steer', text: steer }, early)
  const id = submit(j.dir, j.binding, 1, cancel)
  const entry = journal.nextCommand()
  assert.equal(entry.command.id, id)
  assert.equal(j.view().execution, 'stopping')
  assert.throws(() => submit(j.dir, j.binding, j.view().revision, cancel), /not open/)
  entry.update('stopped')
  assert.equal(j.view().execution, 'stopping')
  const { lease: _, ...binding } = j.binding
  publish(join(j.dir, 'guard.json'), {
    binding, pid: process.pid, deadline: input.deadline, reportedAt: Date.now(), state: 'stop-unconfirmed',
  })
  assert.equal(j.view().execution, 'stop-unconfirmed')
  assert.deepEqual(j.view().commands.map((c) => c.status), ['stop-unconfirmed', 'rejected'])
})

test('ordinary control limit leaves a reserved, fenced cancel slot', (t) => {
  const j = job(t)
  claimJob(j.dir, j.binding.envelopeDigest)
  const journal = openJournal(j.dir, j.binding.envelopeDigest)
  journal.record('accepted', { execution: 'running' })
  for (let i = 0; i < 16; i++) {
    submit(j.dir, j.binding, 0, cancel)
    assert.equal(journal.nextCommand(), undefined)
  }
  const rev = journal.state.revision
  assert.throws(() => submit(j.dir, j.binding, rev, { kind: 'steer', text: steer }), /limit/)
  assert.throws(() => submit(j.dir, j.binding, rev - 1, cancel), /Invalid/)
  const id = submit(j.dir, j.binding, rev, cancel)
  assert.equal(journal.nextCommand().command.id, id)
})

test('cancel is fenced, closes admission, clears queued work before abort and waits for Pi exit', async (t) => {
  const j = job(t, 'linger')
  const exited = j.launch()
  const s = await j.waitFor((s) => s.execution === 'waiting')
  assert.throws(() => submit(j.dir, j.binding, s.revision, { ...cancel, text: steer }), /Invalid control/)
  submit(j.dir, j.binding, s.revision - 1, cancel)
  await j.waitFor((s) => s.commands[0]?.status === 'rejected')
  submit(j.dir, { ...j.binding, lease: 'other' }, j.view().revision, cancel)
  await j.waitFor((s) => s.commands[1]?.status === 'rejected')
  submit(j.dir, j.binding, j.view().revision, { kind: 'steer', text: steer })
  const queued = await j.waitFor((s) => s.commands[2]?.status === 'queued')
  const id = submit(j.dir, j.binding, queued.revision, cancel)
  const stopping = await j.waitFor((s) => s.commands[3]?.status === 'acknowledged')
  assert.equal(stopping.execution, 'stopping')
  process.kill(stopping.mainPid, 0) // abort ack and agent_settled are NOT stop receipts
  assert.throws(() => submit(j.dir, j.binding, stopping.revision, {
    kind: 'answer', decisionId: s.decision.id, confirmed: true,
  }), /not open/)
  assert.equal(await exited, 0)
  const end = viewJob(j.dir, j.binding, stopping.revision)
  assert.equal(end.execution, 'cancelled')
  assert.equal(end.decision, null)
  assert.equal(end.guard, 'exited')
  assert.throws(() => process.kill(s.mainPid, 0), { code: 'ESRCH' })
  assert.deepEqual(end.commands.map((c) => c.status), ['rejected', 'rejected', 'cleared', 'cancelled'])
  assert.equal(end.events.at(-1).type, 'cancelled')
  assert.equal(submit(j.dir, j.binding, queued.revision, cancel, id), id)
  assert.throws(() => submit(j.dir, j.binding, queued.revision, { kind: 'steer', text: steer }, id), /reused/)
  assert.throws(() => submit(j.dir, j.binding, end.revision, cancel), /not open/)
  assert.deepEqual(j.log().slice(-3).map((c) => c.type), ['steer', 'clear_queue', 'abort'])
  assert.ok(!JSON.stringify(end).includes(steer))
})

for (const scenario of ['stall-clear', 'stall-abort']) {
  test('cancel escalates on ' + scenario + ' without continuing queued work', async (t) => {
    const j = job(t, scenario)
    const exited = j.launch()
    const s = await j.waitFor((s) => s.execution === 'waiting')
    submit(j.dir, j.binding, s.revision, { kind: 'steer', text: steer })
    const queued = await j.waitFor((s) => s.commands[0]?.status === 'queued')
    submit(j.dir, j.binding, queued.revision, cancel)
    assert.equal(await exited, 0)
    assert.equal(j.view().execution, 'cancelled')
    assert.equal(j.view().commands[0].status, scenario === 'stall-clear' ? 'unknown' : 'cleared')
    assert.equal(j.log().at(-1).type, scenario === 'stall-clear' ? 'clear_queue' : 'abort')
    assert.throws(() => process.kill(s.mainPid, 0), { code: 'ESRCH' })
  })
}

if (process.env.PI_BIN) test('installed Pi cancel on held confirmation never runs a queued steer', async (t) => {
  const server = await startFixture()
  t.after(() => server.close())
  const j = job(t, 'normal', server.port)
  const exited = j.launch()
  const s = await j.waitFor((s) => s.execution === 'waiting')
  await j.attach({ kind: 'steer', text: steer })
  await j.waitFor((s) => s.commands[0]?.status === 'queued')
  await j.attach(cancel)
  assert.equal(await exited, 0)
  assert.equal(j.view().execution, 'cancelled')
  assert.equal(j.view().commands[0].status, 'cleared')
  assert.equal(server.requests.length, 1)
  assert.throws(() => process.kill(s.mainPid, 0), { code: 'ESRCH' })
})

test('guard loss between started and the session recheck blocks Accepted and stops Pi', async (t) => {
  const j = job(t, 'delay-state')
  const exited = j.launch()
  const s = await j.waitFor((s) => s.disposition === 'started')
  j.killGuard()
  await exited
  const end = await j.waitFor((s) => s.execution === 'unknown')
  assert.equal(end.accepted, undefined)
  assert.throws(() => submit(j.dir, j.binding, end.revision, cancel), /not open/)
  await j.waitFor(() => {
    try { process.kill(s.mainPid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  })
})

// A disposable copy, not an injectable launcher in the shipped code. No
// production service, systemd or network access, even on a Linux test host.
const fakeManaged = `
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
export async function startManaged({ sessionId, scenario }) {
  const mark = name => appendFileSync('scope.log', name + ' ')
  const child = spawn(process.execPath, [${JSON.stringify(fixture('scripted-pi.mjs'))}, '--mode', 'rpc',
    '--session-id', sessionId, '--session-dir', '/work/sessions'], { cwd: 'work', env: {} })
  return {
    child,
    async ready() {
      await delay(50)
      mark('ready')
      if (!child.stdout.listenerCount('data') || child.stdin.bytesWritten || scenario === 'deny') throw Error('Not ready')
    },
    async stop() { mark('stop'); return scenario !== 'stop-failed' },
    async quiescent() { mark('quiescent'); return scenario !== 'still-running' },
  }
}
`

for (const scenario of ['normal', 'workspace', 'stop-failed', 'still-running', 'deny', 'wrong-mode', 'missing-flag']) {
  test('managed controller uses only the scoped launcher: ' + scenario, async (t) => {
    const j = job(t, 'normal', undefined, scenario === 'workspace')
    const { dir, binding } = j
    const identity = { profileDigest: digest('p'), imageDigest: digest('i'), inputDigest: digest('bytes'),
      machineId: 'm_test', tag: '0123456789abcdef' }
    const file = join(dir, 'input.json')
    const managed = scenario !== 'wrong-mode'
    if (managed) {
      const input = { ...read(file), ...identity, mode: 'managed', scenario, extra: 'private' }
      publish(file, input, true)
      binding.envelopeDigest = digest(JSON.stringify(input))
    }
    const input = claimJob(dir, binding.envelopeDigest)
    if (managed) for (const [key, value] of Object.entries(identity)) assert.equal(j.view()[key], value)
    mkdirSync(join(dir, 'remote'))
    mkdirSync(join(dir, 'work'))
    publish(join(dir, 'package.json'), { type: 'module' })
    for (const name of ['jobs.js', 'policy.js', 'storage.js', 'remote/main.mjs', 'remote/rpc.mjs',
      'workspace.js', 'remote/autonomous.mjs', 'remote/deepseek.mjs', 'remote/role-prompts.mjs',
      'remote/coding-contract.mjs', 'remote/coding-control.mjs', 'remote/project.mjs'])
      copyFileSync(join(import.meta.dirname, '..', name), join(dir, name))
    writeFileSync(join(dir, 'remote/managed.mjs'), fakeManaged)
    const { lease: _, ...publicBinding } = binding
    const env = { PIIB_EXPECTED: binding.envelopeDigest }
    if (scenario !== 'missing-flag') env.PIIB_MANAGED = '1'
    const done = supervise({ entry: join(dir, 'remote/main.mjs'), cwd: dir, env, deadline: input.deadline,
      reportPath: join(dir, 'guard.json'), binding: publicBinding })
    const mismatch = ['wrong-mode', 'missing-flag'].includes(scenario)
    const blocked = mismatch || scenario === 'deny'
    if (!blocked) {
      const waiting = await j.waitFor((s) => s.execution === 'waiting')
      assert.match(waiting.sessionFile, /^\/work\/sessions\//)
      if (scenario === 'workspace') {
        submit(dir, binding, waiting.revision, { kind: 'answer', decisionId: waiting.decision.id, confirmed: true })
        const idle = await j.waitFor(s => s.execution === 'idle')
        submit(dir, binding, idle.revision, follow)
        const next = await j.waitFor(s => s.execution === 'idle' && s.turn === 2)
        assert.equal(next.mainPid, waiting.mainPid)
        assert.equal(next.sessionFile, waiting.sessionFile)
        assert.equal(readFileSync(join(dir, 'scope.log'), 'utf8'), 'ready ')
        submit(dir, binding, next.revision, close)
      } else submit(dir, binding, waiting.revision, cancel)
    }
    assert.equal((await done).state, 'exited')
    const end = j.view()
    const expected = blocked ? 'blocked' : scenario === 'workspace' ? 'settled' :
      scenario === 'normal' ? 'cancelled' : 'stop-unconfirmed'
    assert.equal(end.execution, expected)
    assert.equal(end.diagnostic, true)
    assert.equal(end.verified, undefined)
    assert.equal(end.extra, undefined)
    assert.equal(end.lease, undefined)
    if (managed) for (const [key, value] of Object.entries(identity)) assert.equal(end[key], value)
    const log = join(dir, 'scope.log')
    if (mismatch) assert.equal(existsSync(log), false)
    else assert.equal(readFileSync(log, 'utf8'), 'ready stop quiescent ')
    if (blocked) assert.equal(existsSync(join(dir, 'work/rpc.log')), false)
    else if (scenario === 'workspace') {
      assert.deepEqual(end.commands.map(c => c.status), ['observed', 'settled', 'closed'])
      assert.deepEqual(j.log().filter(r => r.type === 'prompt').map(r => r.message), [prompt, follow.text])
    } else {
      assert.equal(end.commands[0].status, expected)
      assert.deepEqual(j.log().slice(-2).map((c) => c.type), ['clear_queue', 'abort'])
    }
  })
}
