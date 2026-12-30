import assert from 'node:assert/strict'
import test from 'node:test'
import { registerControls } from '../index.js'

const CWD = '/work/project'
const TASK = '  Fix  the bug in src/app.js\nKeep trailing spaces  '

function harness({ invoke, confirm } = {}) {
  const events = {}, requests = [], confirmations = [], notifications = [], entries = []
  const manual = [], syncs = []
  let handler
  const ctx = {
    hasUI: true,
    mode: 'tui',
    source: 'interactive',
    cwd: CWD,
    ui: {
      notify(message, type = 'info') {
        notifications.push({ message, type })
      },
      async confirm(title, message, options) {
        const call = { title, message, options }
        confirmations.push(call)
        return confirm ? await confirm(call, { ctx, confirmations, requests }) : true
      },
      async select(...args) {
        assert.fail('Unexpected selection: ' + JSON.stringify(args))
      },
    },
  }
  const pi = {
    on(event, fn) { events[event] = fn },
    registerCommand(name, command) {
      assert.equal(name, 'instabox')
      handler = command.handler
    },
    appendEntry(entry) { entries.push(entry) },
  }
  registerControls(pi, async (request, options) => {
    const call = { request, options }
    requests.push(call)
    if (invoke) return await invoke(request, options, call)
    return { summary: 'Job completed.', terminal: true }
  }, async request => {
    manual.push(request)
    throw Error('Unexpected manual action.')
  }, async request => {
    syncs.push(request)
    throw Error('Unexpected sync action.')
  })
  const send = args => handler(args, ctx)
  const input = event => events.input({ source: 'interactive', ...event }, ctx)
  const status = async () => {
    const before = notifications.length
    await send('route status')
    assert.equal(notifications.length, before + 1)
    return notifications.at(-1).message
  }
  return { ctx, events, requests, confirmations, notifications, entries, manual, syncs, send, input, status }
}

function assertNoTaskEntry(h, task) {
  assert.equal(h.entries.some(entry => JSON.stringify(entry).includes(task)), false)
}

const routeConfirmation = (mode, config) =>
  `Route ${mode === 'auto' ? 'coding requests' : 'all plain tasks'} in this session to InstaBox?\n` +
  `Project: ${CWD}\nSettings: ${JSON.stringify(config)}\n` +
  'Each job still needs approval. Declined or failed requests are not sent locally. /instabox route local disables routing.'

test('defaults local: ordinary eligible input is never claimed, no opt-in means no forwarding', async () => {
  const h = harness()
  const task = 'Read package.json, update the test script, then run the tests'
  assert.equal(await h.status(), 'Routing: local')
  assert.deepEqual(await h.input({ text: task }), { action: 'continue' })
  assert.equal(h.requests.length, 0)
  assert.equal(h.confirmations.length, 0)
  assertNoTaskEntry(h, task)

  // Declining the explicit route confirmation also leaves routing disabled.
  const declined = harness({ confirm: () => false })
  await declined.send('route remote daily')
  assert.equal(declined.confirmations.length, 1)
  assert.equal(declined.confirmations[0].title, 'Pi InstaBox')
  assert.equal(await declined.status(), 'Routing: local')
  assert.deepEqual(await declined.input({ text: task }), { action: 'continue' })
  assert.equal(declined.requests.length, 0)
  assertNoTaskEntry(declined, task)
})

test('explicit auto opt-in routes an eligible multi-step task through show with full preview approval', async () => {
  const task = 'Read package.json, update the test script, then run the tests'
  const preview = 'Full coding approval\nTask: ' + task + '\nFiles: package.json, README.md'
  const h = harness({
    invoke: async (request, options, call) => {
      call.preview = preview
      call.previewApproved = await options.confirm(preview)
      call.operatorActive = options.operatorActive()
      return { summary: 'Coding job finished.', terminal: true }
    },
  })
  await h.send('route auto daily --test --focus=src/,README.md')
  const config = { mode: 'auto', target: 'daily', test: true, focus: ['src/', 'README.md'] }
  assert.deepEqual(h.confirmations, [{
    title: 'Pi InstaBox',
    message: routeConfirmation('auto', config),
    options: { signal: h.confirmations[0].options.signal },
  }])
  assert.deepEqual(h.notifications, [{ message: 'Routing: auto → daily. /instabox route local to disable.', type: 'info' }])
  assert.deepEqual(JSON.parse((await h.status()).slice('Routing: '.length)), config)

  assert.deepEqual(await h.input({ text: task }), { action: 'handled' })
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.requests[0].request, {
    action: 'code', target: 'daily', test: true, focus: ['src/', 'README.md'], text: task,
  })
  assert.equal(h.requests[0].call, undefined)
  assert.equal(h.requests[0].preview, preview)
  assert.equal(h.requests[0].previewApproved, true)
  assert.equal(h.requests[0].operatorActive, true)
  assert.equal(h.confirmations.length, 2)
  assert.equal(h.confirmations[1].title, 'Pi InstaBox')
  assert.equal(h.confirmations[1].message, preview)
  assert.deepEqual(h.notifications.at(-1), { message: 'Coding job finished.', type: 'info' })
  assertNoTaskEntry(h, task)

  // Auto is selective: non-coding prose remains local.
  assert.deepEqual(await h.input({ text: 'Explain how quicksort works.' }), { action: 'continue' })
  assert.equal(h.requests.length, 1)
  assert.equal(h.confirmations.length, 2)
})

test('remote opt-in preserves exact task text, flags, full preview, and explicit local reset', async () => {
  const h = harness({
    invoke: async (request, options, call) => {
      call.previewApproved = await options.confirm('Approve exactly: ' + request.text)
      return { summary: 'Remote job completed.', terminal: true }
    },
  })
  await h.send('route remote daily --test --warm --focus=src/,README.md')
  const config = { mode: 'remote', target: 'daily', test: true, warm: true, focus: ['src/', 'README.md'] }
  assert.equal(h.confirmations.length, 1)
  assert.equal(h.confirmations[0].message, routeConfirmation('remote', config))
  assert.deepEqual(JSON.parse((await h.status()).slice('Routing: '.length)), config)

  assert.deepEqual(await h.input({ text: TASK }), { action: 'handled' })
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.requests[0].request, {
    action: 'code', target: 'daily', test: true, warm: true,
    focus: ['src/', 'README.md'], text: TASK,
  })
  assert.equal(h.requests[0].request.text, TASK)
  assert.equal(h.requests[0].previewApproved, true)
  assert.equal(h.confirmations[1].message, 'Approve exactly: ' + TASK)
  assertNoTaskEntry(h, TASK)

  await h.send('route local')
  assert.deepEqual(h.notifications.at(-1), { message: 'Routing: local. Existing jobs are unchanged.', type: 'info' })
  assert.equal(await h.status(), 'Routing: local')
  assert.deepEqual(await h.input({ text: TASK }), { action: 'continue' })
  assert.equal(h.requests.length, 1)
  assert.equal(h.confirmations.length, 2)
})

test('autonomous is an explicit route flag and warm plus autonomous is refused without arming', async () => {
  const h = harness()
  await h.send('route remote daily --autonomous --focus=src/')
  const config = { mode: 'remote', target: 'daily', autonomous: true, focus: ['src/'] }
  assert.equal(h.confirmations.length, 1)
  assert.equal(h.confirmations[0].message, routeConfirmation('remote', config))
  assert.deepEqual(await h.input({ text: TASK }), { action: 'handled' })
  assert.deepEqual(h.requests[0].request, {
    action: 'code', target: 'daily', autonomous: true, focus: ['src/'], text: TASK,
  })

  const bad = harness()
  await bad.send('route remote daily --warm --autonomous')
  assert.equal(bad.requests.length, 0)
  assert.equal(bad.notifications.at(-1).type, 'error')
  assert.equal(await bad.status(), 'Routing: local')
  assert.deepEqual(await bad.input({ text: TASK }), { action: 'continue' })
})

test('sessions reset an armed route and invalidate an unconfirmed route', async () => {
  for (const event of ['session_shutdown', 'session_before_switch', 'session_start']) {
    const h = harness()
    await h.send('route remote daily')
    assert.deepEqual(JSON.parse((await h.status()).slice('Routing: '.length)), { mode: 'remote', target: 'daily' })
    await h.events[event]({})
    if (event !== 'session_shutdown') assert.equal(await h.status(), 'Routing: local')
    assert.deepEqual(await h.input({ text: TASK }), { action: 'continue' })
    assert.equal(h.requests.length, 0)
    assertNoTaskEntry(h, TASK)
  }

  let resolveConfirm, confirming
  const started = new Promise(resolve => { confirming = resolve })
  const h = harness({
    confirm: () => new Promise(resolve => {
      resolveConfirm = resolve
      confirming()
    }),
  })
  const pending = h.send('route remote daily')
  await started
  await h.events.session_start({})
  resolveConfirm(true)
  await pending
  assert.equal(await h.status(), 'Routing: local')
  assert.deepEqual(await h.input({ text: TASK }), { action: 'continue' })
  assert.equal(h.requests.length, 0)
})

test('a claimed route failure or declined job approval is handled once and never falls back locally', async () => {
  for (const mode of ['throw', 'deny']) {
    const preview = 'Full preview for ' + TASK
    const h = harness({
      confirm: call => call.message.startsWith('Route ') ? true : mode === 'deny' ? false : true,
      invoke: async (request, options, call) => {
        call.previewApproved = await options.confirm(preview)
        if (mode === 'throw') throw Error('Claimed job failed. Do not resubmit.')
        if (!call.previewApproved) throw Error('Approval declined. Nothing sent.')
        assert.fail('Unexpected approved invoke.')
      },
    })
    await h.send('route remote daily')
    assert.deepEqual(await h.input({ text: TASK }), { action: 'handled' })
    assert.equal(h.requests.length, 1)
    assert.equal(h.requests[0].previewApproved, mode === 'throw')
    assert.equal(h.manual.length, 0)
    assert.equal(h.syncs.length, 0)
    assert.equal(h.notifications.at(-1).type, 'error')
    assert.match(h.notifications.at(-1).message, mode === 'throw' ? /Claimed job failed/ : /Approval declined/)
    assertNoTaskEntry(h, TASK)
  }
})

test('a reserved word in routed text is data, not slash-command syntax', async () => {
  const h = harness()
  await h.send('route remote daily')
  assert.deepEqual(await h.input({ text: '--retry-pilot' }), { action: 'handled' })
  assert.equal(h.requests[0].request.text, '--retry-pilot')
})

test('attachments and attachment-like tasks are refused before any invoke', async () => {
  const h = harness()
  await h.send('route remote daily')
  for (const event of [
    { text: 'Fix the bug in src/app.js', images: [{}] },
    { text: 'Fix the bug in src/app.js', attachments: ['file'] },
    { text: 'Fix @src/app.js' },
  ]) {
    assert.deepEqual(await h.input(event), { action: 'handled' })
    assert.equal(h.requests.length, 0)
    assert.equal(h.notifications.at(-1).type, 'error')
    assert.match(h.notifications.at(-1).message, /plain text and an interactive approval/)
  }
  assertNoTaskEntry(h, 'Fix the bug in src/app.js')

  // Explicit slash code refuses both attachment text and an attached context.
  const slash = harness()
  await slash.send('code daily Fix @src/app.js')
  assert.equal(slash.requests.length, 0)
  assert.match(slash.notifications.at(-1).message, /plain text/)
  await slash.send('code daily Fix the bug')
  assert.equal(slash.requests.length, 1)
  const attached = harness()
  attached.ctx.images = ['file']
  await attached.send('code daily Fix the bug')
  assert.equal(attached.requests.length, 0)
  assert.match(attached.notifications.at(-1).message, /Attachments are not supported/)
})
