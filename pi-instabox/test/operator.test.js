import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { parse, registerControls } from '../index.js'
import { help } from '../manager.js'

const J = '11111111-2222-4333-a444-555555555555'
const text = ' \t"a  b"\r\n  check $HOME; `data`  \n'

function host(reply = () => ({ summary: 'observed' }), manualResult) {
  const events = {}, jobs = [], manual = [], messages = []
  const ctx = {
    hasUI: true, mode: 'tui', cwd: '/dummy',
    ui: {
      notify: (message, type) => { messages.push({ message, type }) },
      select: async () => undefined, confirm: async () => false,
    },
  }
  let handler, tool
  registerControls({
    on(event, fn) { events[event] = fn },
    registerCommand(name, command) { assert.equal(name, 'instabox'); handler = command.handler },
    registerTool(definition) { tool = definition },
  }, (request, options) => {
    jobs.push({ request, options })
    return reply(request, options)
  }, (request, options) => {
    manual.push({ request, options })
    return manualResult ?? (request.action === 'help' ? { help } : { action: request.action })
  })
  return { ctx, events, tool, jobs, manual, messages, send: line => handler(line, ctx) }
}

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  return async () => {
    t.mock.timers.tick(10_000)
    await setImmediate()
  }
}

test('parse the identifiers, not the task; reject ambiguous manual syntax, commands and attachments', () => {
  assert.deepEqual(parse(' run\t daily ' + text), { action: 'run', target: 'daily', text })
  assert.deepEqual(parse(`steer ${J}\n${text}`), { action: 'steer', target: J, text })
  assert.deepEqual(parse('launch fabric 42'), { action: 'launch', target: 'fabric', minutes: 42 })
  assert.deepEqual(parse('init lab pi'), { action: 'init', target: 'lab', preset: 'pi' })
  for (const bad of ['run', 'run ../name text', 'run daily !cmd', 'run daily  /skill:x', 'run daily @file',
    'run daily inspect @file', 'run daily show [Image #4]', 'run daily x\0', 'run daily ' + 'x'.repeat(16385),
    `steer ${J}`, `steer ${J}  \n /help`, 'steer other text', 'promote daily', 'promote sn_1 sn_2',
    'launch fabric 4.2', 'init x bogus', 'list x', 'build pi x', 'cancel m_1', 'reconcile other',
    'attach op_1', 'fetch', `decisions ${J} allow`, `detach ${J}`, 'jobs daily']) assert.throws(() => parse(bad))
})

test('Main clarification is plain text, separately confirmed and bound to the same active UI', async () => {
  const h = host()
  await h.send('code daily Check retries')
  const { clarify } = h.jobs[0].options
  const ask = () => clarify(J, 'QUESTION: Preserve zero?')
  assert.equal(await ask(), undefined)
  h.ctx.ui.editor = async msg => { assert.match(msg, /untrusted Main question/); return 'Yes' }
  assert.equal(await ask(), undefined)
  h.ctx.ui.confirm = async (_, message) => { assert.match(message, /both child models[?]\n"Yes"/); return true }
  assert.equal(await ask(), 'Yes')
  h.ctx.ui.editor = async () => '@somefile'
  await assert.rejects(ask(), /plain text/)
  h.ctx.ui.editor = async () => 'Yes'
  h.ctx.ui.confirm = async () => { h.ctx.cwd = '/changed'; return true }
  assert.equal(await ask(), undefined)
})

test('explicit slash dispatch, editor cancellation and viewer identity; no ordinary input or model route', async () => {
  const h = host()
  assert.deepEqual(await h.events.input({ source: 'interactive', text: 'Fix code and run tests' }, h.ctx), { action: 'continue' })
  await h.send('promote sn_1')
  await h.send('reconcile op_' + J)
  assert.deepEqual(h.manual.map(x => x.request), [
    { action: 'promote', target: 'sn_1' }, { action: 'reconcile', target: 'op_' + J },
  ])
  for (const bad of [undefined, '', ' @attach', '/help', '!run']) {
    h.ctx.ui.editor = async () => bad
    await h.send('run daily')
  }
  assert.equal(h.jobs.length, 0)
  h.ctx.ui.editor = async () => text
  await h.send('run daily')
  await h.send(`steer ${J} ${text}`)
  await h.send('jobs')
  const actions = ['decisions', 'cancel', 'fetch', 'reconcile']
  for (const action of actions) await h.send(`${action} ${J}`)
  assert.deepEqual(h.jobs.map(j => j.request), [
    { action: 'run', target: 'daily', text }, { action: 'steer', target: J, text }, { action: 'jobs' },
    ...actions.map(action => ({ action, target: J })),
  ])
  const { viewerId } = h.jobs[0].options
  assert.ok(viewerId && h.jobs.every(j => j.options.viewerId === viewerId && j.options.repo === '/dummy'))
  const other = host()
  await other.send('jobs')
  assert.notEqual(other.jobs[0].options.viewerId, viewerId)
})

test('workspace commands preserve plain tasks and distinguish managed resume from manual machines', async t => {
  const tick = clock(t)
  const h = host(() => ({ summary: 'idle', stopFollowing: true }))
  h.ctx.ui.editor = async () => text
  await h.send('workspace daily')
  await h.send(`continue ${J} ${text}`)
  await h.send(`resume ${J}`)
  await h.send(`status ${J}`)
  await h.send(`attach ${J}`)
  await tick(); await tick()
  await h.send(`close ${J}`)
  await h.send('resume m_one')
  await h.send('warm sn_one')
  assert.deepEqual(h.jobs.map(j => j.request), [
    { action: 'workspace', target: 'daily', text }, { action: 'continue', target: J, text },
    ...['resume', 'status', 'attach', 'close'].map(action => ({ action, target: J })),
  ])
  assert.deepEqual(h.manual.map(j => j.request), [{ action: 'resume', target: 'm_one' }, { action: 'warm', target: 'sn_one' }])
  assert.equal(h.manual.at(-1).options.repo, h.ctx.cwd)
  for (const bad of ['warm daily', 'warm sn_one 60', 'workspace ../wrong x', 'workspace daily !run', `continue ${J} /login`, 'continue daily text',
    `continue ${J} @file`, 'close m_one', `close ${J} more`, `resume ${J} extra`]) assert.throws(() => parse(bad))
  for (const action of ['workspace', 'continue', 'close', 'status', 'code', 'pickup'])
    assert.ok(!h.tool.parameters.properties.action.enum.includes(action))
})

test('headless, RPC, incomplete UI, attachments and aborted commands cannot dispatch', async () => {
  for (const override of [{ mode: 'rpc' }, { mode: undefined }, { source: 'extension' }, { hasUI: false }, { hasUI: 1 },
    { signal: AbortSignal.abort() }, { images: [{}] }, { attachments: ['file'] }]) {
    const h = host()
    Object.assign(h.ctx, override)
    for (const line of ['promote sn_1', 'run daily x', 'code connected fix', `pickup ${J}`, `steer ${J} hi`, `cancel ${J}`, 'jobs',
      'warm sn_one', 'workspace daily x', `continue ${J} x`, `resume ${J}`, `close ${J}`, `status ${J}`]) await h.send(line)
    assert.equal(h.manual.length + h.jobs.length, 0)
  }
  const h = host()
  delete h.ctx.ui.confirm
  delete h.ctx.ui.select
  for (const line of ['promote sn_1', 'run daily x', 'code connected fix', `pickup ${J}`, `decisions ${J}`]) await h.send(line)
  assert.equal(h.manual.length + h.jobs.length, 0)
})

test('confirm is exact; only explicit deny or allow once answers a decision, never dismissal or late UI', async () => {
  const h = host(), command = new AbortController()
  h.ctx.signal = command.signal
  await h.send('decisions ' + J)
  const { confirm, decide } = h.jobs[0].options
  for (const reply of [true, false, 'true', 'yes', undefined, 'Deny', 'Allow once']) {
    h.ctx.ui.confirm = async () => reply
    h.ctx.ui.select = async (_, choices, options) => {
      assert.deepEqual(choices, ['Deny', 'Allow once'])
      assert.equal(options.timeout, undefined)
      return reply
    }
    assert.equal(await confirm('Charge?'), reply === true)
    assert.equal(await decide('Effect?'), reply === 'Allow once' ? true : reply === 'Deny' ? false : undefined)
  }
  h.ctx.ui.confirm = async () => { h.ctx.mode = 'rpc'; return true }
  assert.equal(await confirm('Lost operator'), false)
  h.ctx.mode = 'tui'
  h.ctx.ui.select = async () => { command.abort(); return 'Allow once' }
  assert.equal(await decide('Expired'), undefined)
  assert.equal(await confirm('Late'), false)
})

test('list includes the exact promoted digest; approval previews are complete or refused', async () => {
  const imageDigest = '1234'.repeat(16)
  const h = host(undefined, { snapshots: [{ id: 'sn_2', recipe: 'fabric', stage: 'promoted', imageDigest }] })
  await h.send('list')
  assert.ok(h.messages[0].message.includes('sn_2  promoted  imageDigest: ' + imageDigest))
  const { confirm } = h.manual[0].options, shown = []
  h.ctx.ui.confirm = async (_, message) => { shown.push(message); return true }
  const preview = 'approved task ' + 'x'.repeat(40000) + '\nall files and costs'
  assert.equal(await confirm(preview), true)
  await assert.rejects(confirm('x'.repeat(256 * 1024 + 1)), /complete approval/)
  await assert.rejects(confirm('hide\x1b[2Jcharge'), /complete approval/)
  assert.deepEqual(shown, [preview])
})

test('captured tool cannot reach operator actions via schema, direct calls, help or job reconciliation', async () => {
  const h = host(), call = (action, target) => h.tool.execute('1', { action, target }, undefined, undefined, h.ctx)
  const choices = h.tool.parameters.properties.action.enum
  for (const action of ['promote', 'warm', 'run', 'code', 'pickup', 'workspace', 'continue', 'close', 'status', 'jobs', 'attach', 'detach', 'steer', 'decisions', 'cancel', 'fetch']) {
    assert.ok(!choices.includes(action))
    await assert.rejects(call(action, 'sn_1'), /Unsupported/)
  }
  await assert.rejects(call('reconcile', J), /Unsupported/)
  assert.equal(h.manual.length + h.jobs.length, 0)
  assert.doesNotMatch(JSON.stringify(await call('help')), /promote|\/instabox (run|warm)/)
  await call('reconcile', 'op_' + J)
  assert.equal(h.manual.at(-1).request.target, 'op_' + J)
  await h.send('help')
  assert.match(h.messages.at(-1).message, /\/instabox run/)
})

test('attach displays before acknowledging, follows serially after slash return and stops on terminal', async t => {
  const tick = clock(t), command = new AbortController(), gate = Promise.withResolvers(), order = []
  const h = host(async () => {
    const n = h.jobs.length
    if (n === 2) await gate.promise
    return { summary: 'event ' + n, terminal: n === 2, displayed: async () => order.push('cursor ' + n) }
  })
  h.ctx.signal = command.signal
  h.ctx.ui.notify = async message => { await Promise.resolve(); order.push(message) }
  await h.send('attach ' + J)
  assert.deepEqual(order, ['event 1', 'cursor 1'])
  command.abort()
  await tick()
  await tick()
  assert.equal(h.jobs.length, 2)
  assert.equal(h.jobs[1].options.signal.aborted, false)
  gate.resolve()
  await setImmediate()
  await tick()
  assert.deepEqual(order, ['event 1', 'cursor 1', 'event 2', 'cursor 2'])
  assert.deepEqual(h.jobs.map(j => j.request.action), ['attach', 'attach'])
})

test('replacing an attachment serializes reads and prevents stale notices and timer leaks', async t => {
  const tick = clock(t), gate = Promise.withResolvers()
  const h = host(() => h.jobs.length === 1 ? gate.promise : { summary: 'current' })
  const stale = h.send('attach ' + J)
  await setImmediate()
  const fresh = h.send('attach ' + J)
  await setImmediate()
  assert.equal(h.jobs.length, 1)
  assert.equal(h.jobs[0].options.signal.aborted, true)
  gate.resolve({ summary: 'stale' })
  await Promise.all([stale, fresh])
  await tick()
  assert.equal(h.jobs.length, 3)
  assert.deepEqual(h.messages.map(m => m.message), ['current'])
  await h.send('detach')
  await tick()
  assert.equal(h.jobs.length, 3)
})

test('detach, session changes and abort stop only the viewer, including an outstanding read', async t => {
  const tick = clock(t)
  for (const reason of ['detach', 'session_before_switch', 'session_shutdown', 'agent_settled', 'abort']) {
    const command = new AbortController(), gate = Promise.withResolvers()
    const h = host(() => gate.promise)
    h.ctx.signal = command.signal
    const read = h.send('attach ' + J)
    await setImmediate()
    if (reason === 'detach') await h.send('detach')
    else if (reason === 'abort') command.abort()
    else h.events[reason]({ aborted: true })
    let advanced = false
    gate.resolve({ summary: 'stale', displayed: () => { advanced = true } })
    await read
    await tick()
    assert.equal(advanced, false)
    assert.equal(h.messages.some(m => m.message === 'stale'), false)
    assert.equal(h.jobs[0].options.signal.aborted, true)
    assert.equal(h.jobs.length, 1)
  }
})

test('failed UI never advances the cursor; terminal escapes and error secrets stay out of notices', async t => {
  const tick = clock(t)
  let advanced = false
  const h = host(() => ({ summary: 'snapshot', displayed: () => { advanced = true } }))
  h.ctx.ui.notify = async () => { throw Error('UI offline') }
  await h.send('attach ' + J)
  await tick()
  assert.equal(advanced, false)
  assert.equal(h.jobs.length, 1)
  const z = host(({ action }, { progress }) => {
    if (action === 'cancel') throw Error('Authorization: Bearer dummy-value')
    progress('state\r\u202e')
    return { summary: 'job\x1b[2J', private: 'not for display' }
  })
  await z.send('jobs')
  await z.send('cancel ' + J)
  assert.deepEqual(z.messages.map(m => m.type), ['info', 'info', 'error'])
  assert.doesNotMatch(z.messages.map(m => m.message).join(' '), /[\r\x1b\u202e]|dummy-value|not for display/)
})
