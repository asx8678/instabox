import assert from 'node:assert/strict'
import test from 'node:test'
import { parse, registerControls } from '../index.js'

const M = 'm_A-1_lab', J = '11111111-2222-4333-a444-555555555555'
const actions = ['sync', 'diff', 'conflicts', 'resolve', 'merge', 'undo']
const command = (action, target) => `${action} ${target}${action === 'resolve' ? ' 7 edited' : ''}`
const syncHelp = /\/instabox (?:sync|diff|conflicts|resolve|merge|undo)\b/

// No provider or filesystem: even wrong dispatches are captured locally.
function host(sync = () => ({ summary: 'ok' })) {
  const events = {}, messages = [], calls = [], other = []
  const ctx = {
    mode: 'tui', source: 'interactive', hasUI: true, cwd: '/project with space/雪',
    ui: { notify(message, level) { messages.push({ message, level }) }, confirm: async () => false },
  }
  let send, tool
  registerControls({
    on(event, handler) { events[event] = handler },
    registerCommand(name, { handler }) {
      assert.equal(name, 'instabox')
      send = line => handler(line, ctx)
    },
    registerTool(definition) { tool = definition },
  }, request => other.push(request), request => {
    other.push(request)
    return { help: true }
  }, (request, options) => {
    calls.push({ request, options })
    return sync(request, options)
  })
  return { send, ctx, tool, events, calls, other, messages }
}

test('only exact machine and job IDs; resolve takes one positive decimal safe integer and a side', () => {
  for (const target of [J, M, 'm_' + 'a'.repeat(120)]) {
    for (const action of actions.filter(a => a !== 'resolve')) {
      assert.deepEqual(parse(` ${action}\t${target} `), { action, target })
      assert.throws(() => parse(`${action} ${target} extra`))
    }
    for (const choice of ['local', 'remote', 'edited']) {
      const number = Number.MAX_SAFE_INTEGER
      assert.deepEqual(parse(`resolve ${target} ${number} ${choice}`), { action: 'resolve', target, number, choice })
    }
  }
  for (const target of ['', 'daily', 'm_', 'm_../escape', 'm_x/y', 'm_' + 'a'.repeat(121), 'sn_x', 'op_' + J,
    J.slice(0, -1), J + '0', J.toUpperCase(), '@file', 'm_1\x00']) {
    for (const action of actions) assert.throws(() => parse(command(action, target)))
  }
  for (const args of ['', '1', 'remote', '0 local', '01 local', '+1 local', '-1 local', '1.0 local', '1e1 local',
    '0xff edited', '9007199254740992 local', '1 both', '1 LOCAL', '1 remote extra', 'edited 1'])
    assert.throws(() => parse(`resolve ${J} ${args}`))
})

test('explicit TUI dispatch for machines and jobs, with signal, repo, progress and sanitized summary only', async () => {
  const h = host((_, { progress }) => {
    progress('reading\r\x1b[2J')
    return { summary: 'Worktree: /review dir\n#7: 雪 file\x1b[31m\u202e', warning: true, raw: 'not for display' }
  })
  assert.deepEqual(await h.events.input({ source: 'interactive', text: 'Fix code and run tests' }, h.ctx), { action: 'continue' })
  for (const target of [M, J]) for (const action of actions) {
    const line = command(action, target)
    await h.send(line)
    const { request, options } = h.calls.at(-1)
    assert.deepEqual(request, parse(line))
    assert.equal(options.repo, h.ctx.cwd)
    assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted)
    assert.equal(typeof options.confirm, 'function')
    assert.deepEqual(h.messages.slice(-2), [
      { message: 'reading\\u{d}', level: 'info' },
      { message: 'Worktree: /review dir\n#7: 雪 file\\u{202e}', level: 'warning' },
    ])
  }
  assert.equal(h.calls.length, 12)
  assert.deepEqual(h.other, [])
})

test('only interactive help advertises sync; legacy tool cannot route it even when called directly', async () => {
  const h = host()
  const call = action => h.tool.execute('id', { action, target: M }, undefined, undefined, h.ctx)
  for (const action of actions) {
    assert.ok(!h.tool.parameters.properties.action.enum.includes(action))
    await assert.rejects(call(action), /Unsupported/)
  }
  assert.deepEqual(h.other, [])
  assert.doesNotMatch(JSON.stringify(await call('help')), syncHelp)
  await h.send('help')
  const text = h.messages.at(-1).message
  for (const action of actions) assert.ok(text.includes(`/instabox ${action} M|J`))
  assert.ok(text.includes('N local|remote|edited'))
  for (const override of [{ mode: 'rpc' }, { mode: undefined }, { hasUI: false }, { source: 'extension' }]) {
    const headless = host()
    Object.assign(headless.ctx, override)
    for (const line of ['help', '', 'sync', 'resolve bad']) {
      await headless.send(line)
      assert.doesNotMatch(headless.messages.at(-1).message, syncHelp)
    }
    assert.deepEqual(headless.calls, [])
  }
  assert.deepEqual(h.calls, [])
})

test('RPC, absent operator, attachments, cancellation, missing repo and incomplete UI never dispatch', async () => {
  for (const override of [{ mode: 'rpc' }, { mode: undefined }, { source: 'extension' }, { hasUI: 1 }, { hasUI: false },
    { cwd: undefined }, { cwd: '.' }, { images: [{}] }, { attachments: ['a'] }, { attachments: {} },
    { signal: AbortSignal.abort() }, { ui: undefined }, { ui: { notify() {} } }, { ui: { confirm() {} } }]) {
    const h = host()
    Object.assign(h.ctx, override)
    for (const action of actions) await h.send(command(action, M))
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.other, [])
  }
})

test('approval is exact true and unsafe or incomplete previews never reach the dialog', async () => {
  const answers = [], shown = []
  const h = host(async (_, { confirm }) => {
    answers.push(await confirm('Apply changes?'))
    return { summary: 'done' }
  })
  for (const answer of [false, undefined, 'true', 1, true]) {
    h.ctx.ui.confirm = async (_, text, { signal }) => { shown.push({ text, signal }); return answer }
    await h.send(`merge ${J}`)
  }
  assert.deepEqual(answers, [false, false, false, false, true])
  assert.deepEqual(shown, h.calls.map(({ options }) => ({ text: 'Apply changes?', signal: options.signal })))
  for (const message of ['unsafe\x1b[2J', 'x'.repeat(256 * 1024 + 1)]) {
    const bad = host((_, { confirm }) => confirm(message))
    bad.ctx.ui.confirm = async () => { shown.push(message); return true }
    await bad.send(`undo ${M}`)
    assert.match(bad.messages.at(-1).message, /complete approval/)
  }
  assert.equal(shown.length, 5)
})

test('late approval fails after abort, session switch, shutdown or lost operator', async () => {
  for (const reason of ['abort', 'session_before_switch', 'session_shutdown', 'session_start', 'rpc', 'attachment', 'no confirm']) {
    const controller = new AbortController(), dialog = Promise.withResolvers(), opened = Promise.withResolvers()
    let approved
    const h = host(async (_, { confirm }) => {
      approved = await confirm('Undo?')
      return { summary: 'finished' }
    })
    h.ctx.signal = controller.signal
    h.ctx.ui.confirm = () => { opened.resolve(); return dialog.promise }
    const pending = h.send(`undo ${M}`)
    await opened.promise
    if (reason === 'abort') controller.abort()
    else if (reason === 'rpc') h.ctx.mode = 'rpc'
    else if (reason === 'attachment') h.ctx.attachments = ['file']
    else if (reason === 'no confirm') delete h.ctx.ui.confirm
    else h.events[reason]()
    dialog.resolve(true)
    await pending
    assert.equal(approved, false, reason)
    if (reason === 'abort' || reason.startsWith('session_')) {
      assert.equal(h.calls[0].options.signal.aborted, true)
      assert.deepEqual(h.messages, [])
    }
  }
})
