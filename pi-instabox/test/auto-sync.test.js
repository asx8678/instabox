import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { registerControls } from '../index.js'

const J = '11111111-2222-4333-a444-555555555555', C = '22222222-2222-4333-a444-555555555555'
const M = 'm_manual', manual = { kind: 'manual', generation: C, digest: 'f'.repeat(64) }
const idle = (revision = 4, commands = []) => ({
  summary: 'complete', observation: { commands, revision, checkpoint: { revision, kind: 'idle' } },
})
const command = (kind, status) => ({ id: C, kind, status })
const follow = kind => ({ summary: 'submitted', follow: { target: J, after: 4, kind, command: C } })

function host(t) {
  const original = process.env.PI_INSTABOX_AUTO_SYNC
  process.env.PI_INSTABOX_AUTO_SYNC = '1'
  t.after(() => { if (original === undefined) delete process.env.PI_INSTABOX_AUTO_SYNC; else process.env.PI_INSTABOX_AUTO_SYNC = original })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const messages = [], reads = [], calls = [], events = {}, jobs = []
  const ctx = { mode: 'tui', hasUI: true, cwd: '/checkout', source: 'interactive', ui: {
    notify(text, type) { messages.push({ text, type }) }, confirm: async () => true, select: async () => undefined,
  } }
  const h = { ctx, messages, reads, calls, events, jobs, receipt: { follow: { target: J, after: 0, kind: 'launch' }, summary: 'started' },
    status: () => idle(), sync: () => ({ summary: 'review ready' }),
    async tick() { t.mock.timers.tick(3100); await setImmediate() } }
  registerControls({ on(name, fn) { events[name] = fn }, registerCommand(_, def) { h.send = line => def.handler(line, ctx) } },
    async (r, o) => {
      if (r.action === 'status' || r.action === 'attach') { reads.push({ r, o }); return h.status() }
      jobs.push(r.action); return h.receipt
    }, async () => ({ machine: M, workspace: 'reused' }), async (r, o) => { calls.push({ r, o }); return h.sync(r, o) })
  return h
}

for (const action of ['run', 'workspace']) test(`${action} follows a structured job then stages exactly once without approval authority`, async t => {
  const h = host(t)
  let n = 0
  h.status = () => ++n === 1 ? { summary: 'working', observation: { revision: 1, commands: [] } } : idle()
  await h.send(`${action} sample task`)
  await h.tick(); await h.tick(); await h.tick()
  assert.equal(h.reads.length, 2); assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].r, { action: 'diff', target: J })
  assert.deepEqual(h.calls[0].o.observation, { revision: 4, kind: 'idle' })
  assert.equal(h.calls[0].o.repo, '/checkout'); assert.equal(h.calls[0].o.confirm, undefined)
  assert.equal(h.reads[0].o.confirm, undefined)
  assert.match(h.messages.at(-1).text, /Automatic review/)
})

test('follow-up ignores previous idle until the exact acknowledged command is observed', async t => {
  const h = host(t)
  h.receipt = follow('continue')
  await h.send(`continue ${J} next`)
  await h.tick()
  h.status = () => idle(5, [{ ...command('continue', 'settled'), id: J }])
  await h.tick(); assert.equal(h.calls.length, 0)
  h.status = () => idle(9, [command('continue', 'settled')])
  await h.tick(); await h.tick()
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].o.observation.revision, 9)
})

test('no busy polling during questions, no implied answer, explicit decisions rearm return', async t => {
  const h = host(t)
  h.status = () => ({ summary: 'decision', observation: { decision: true, commands: [], revision: 3 } })
  await h.send('workspace daily task'); await h.tick(); await h.tick()
  assert.equal(h.reads.length, 1); assert.deepEqual(h.jobs, ['workspace']); assert.equal(h.calls.length, 0)
  h.receipt = follow('answer'); h.status = () => idle(7, [command('answer', 'observed')])
  await h.send(`decisions ${J}`); await h.tick(); assert.equal(h.calls.length, 1)
})

test('a question visible during answer dispatch is not a second decision or a completed turn', async t => {
  const h = host(t)
  h.receipt = follow('answer')
  h.status = () => ({ summary: 'old question', observation: { revision: 5, decision: true,
    commands: [command('answer', 'dispatching')] } })
  await h.send(`decisions ${J}`); await h.tick()
  assert.equal(h.calls.length, 0)
  h.status = () => idle(8, [command('answer', 'observed')])
  await h.tick(); assert.equal(h.calls.length, 1)
  assert.ok(!h.messages.some(m => m.text === 'old question'))
})

test('an inexact receipt or mismatched observation cannot authorize collection', async t => {
  const h = host(t)
  h.receipt = follow('continue')
  h.status = () => idle(6, [command('continue', 'dispatching')])
  await h.send(`continue ${J} next`); await h.tick()
  assert.match(h.messages.at(-1).text, /Completion does not match/)
  h.status = () => { const s = idle(7, [command('continue', 'settled')]); s.observation.revision++; return s }
  await h.send(`continue ${J} next`); await h.tick()
  assert.match(h.messages.at(-1).text, /Inconsistent completion/)
  assert.equal(h.calls.length, 0)
})

test('close waits through packaging, not a forged summary or partial result', async t => {
  const h = host(t)
  h.receipt = follow('close')
  const observation = { commands: [command('close', 'closed')], revision: 9 }
  h.status = () => ({ terminal: true, summary: 'complete', observation: { ...observation, packaging: true } })
  await h.send(`close ${J}`); await h.tick(); assert.equal(h.calls.length, 0)
  h.status = () => ({ terminal: true, summary: 'closed', observation: { ...observation, checkpoint: { kind: 'sealed', revision: 9 } } })
  await h.tick(); assert.equal(h.calls[0].o.observation.kind, 'sealed')
  h.status = () => ({ terminal: true, summary: 'complete', observation })
  await h.send(`attach ${J}`); await h.tick(); assert.equal(h.calls.length, 1)
})

test('explicit attach recovers a missed result; a sleeping VM is never woken', async t => {
  const h = host(t)
  h.status = () => ({ stopFollowing: true, summary: 'sleeping' })
  await h.send('workspace daily start'); await h.tick(); await h.tick()
  assert.equal(h.reads.length, 1); assert.equal(h.calls.length, 0)
  h.status = () => ({ ...idle(), stopFollowing: true })
  await h.send(`attach ${J}`); await h.tick()
  assert.equal(h.calls.length, 1); assert.deepEqual(h.jobs, ['workspace'])
})

for (const reason of ['detach', 'shutdown', 'switch', 'operator', 'project']) test(`late status ignored on ${reason}`, async t => {
  const h = host(t), gate = Promise.withResolvers()
  h.status = () => gate.promise
  await h.send('workspace daily start'); await h.tick()
  if (reason === 'detach') await h.send('detach')
  if (reason === 'shutdown') h.events.session_shutdown()
  if (reason === 'switch') h.events.session_before_switch()
  if (reason === 'operator') h.ctx.source = 'extension'
  if (reason === 'project') h.ctx.cwd = '/other-project'
  gate.resolve(idle()); await setImmediate(); await h.tick()
  assert.equal(h.calls.length, 0); assert.equal(h.reads.length, 1)
  assert.ok(!h.messages.some(m => m.text === 'complete'))
})

test('missed packaging on attach is retried only within a bounded window', async t => {
  const h = host(t)
  h.status = () => ({ summary: 'packaging', terminal: true, observation: { revision: 7, commands: [], packaging: true } })
  await h.send(`attach ${J}`)
  for (let i = 0; i < 16; i++) await h.tick()
  assert.equal(h.reads.length, 10); assert.equal(h.calls.length, 0)
})

test('a vanished operator leaves no stale subscription blocking a later reattachment', async t => {
  const h = host(t)
  await h.send('workspace daily start'); h.ctx.hasUI = false; await h.tick()
  h.ctx.hasUI = true; h.status = () => ({ ...idle(), stopFollowing: true })
  await h.send(`attach ${J}`)
  assert.equal(h.calls.length, 1)
})

test('detach aborts the manual wait and never schedules a read from a late guest event', async t => {
  const h = host(t), gate = Promise.withResolvers()
  let pending
  h.sync = () => ({ summary: 'prepared', watchApproved: true, watch: signal => { pending = signal; return gate.promise } })
  await h.send('warm sn_image'); await h.tick()
  await h.send('detach'); assert.equal(pending.aborted, true)
  gate.resolve(manual); await setImmediate(); await h.tick(); assert.equal(h.calls.length, 1)
})

test('warm preparation uses upload approval, then only a read-only generation-bound diff', async t => {
  const h = host(t)
  h.sync = async (r, o) => {
    if (r.action === 'diff') return { summary: 'changes ready' }
    assert.equal(o.prepareWarm, true); assert.equal(await o.confirm('send?'), true)
    return { summary: 'prepared', watchApproved: true, watch: async () => manual }
  }
  await h.send('warm sn_image'); await h.tick(); await h.tick()
  assert.deepEqual(h.calls.map(c => c.r), [{ action: 'sync', target: M }, { action: 'diff', target: M }])
  assert.equal(h.calls[1].o.confirm, undefined); assert.deepEqual(h.calls[1].o.observation, manual)
})

test('declining the passive watch does not arm it; opt-out suppresses all automatic actions', async t => {
  const h = host(t)
  h.ctx.ui.confirm = async () => false
  h.sync = () => ({ summary: 'unchanged', watch: () => assert.fail('unapproved watcher') })
  await h.send('warm sn_image'); await h.tick()
  process.env.PI_INSTABOX_AUTO_SYNC = '0'
  await h.send('warm sn_image'); await h.send('workspace daily setup'); await h.tick()
  assert.equal(h.calls.length, 1); assert.equal(h.reads.length, 0)
})
