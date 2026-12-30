import assert from 'node:assert/strict'
import test from 'node:test'
import { routeDecision, routeMode } from '../routing.js'

test('routeMode parses local/status and explicit auto/remote options', () => {
  assert.deepEqual(routeMode('local'), { mode: 'local' })
  assert.deepEqual(routeMode('  status  '), { mode: 'status' })
  assert.deepEqual(routeMode('remote daily'), { mode: 'remote', target: 'daily' })
  assert.deepEqual(routeMode('auto daily --test --warm'), { mode: 'auto', target: 'daily', test: true, warm: true })
  assert.deepEqual(routeMode('remote daily --focus=src/,README.md --test --autonomous'), {
    mode: 'remote', target: 'daily', focus: ['src/', 'README.md'], test: true, autonomous: true,
  })
})

test('routeMode rejects ambiguous flags, invalid focus, and warm autonomous conflicts', () => {
  for (const bad of [undefined, null, '', ' ', 'unknown', 'local extra', 'status daily', 'remote', 'remote ../daily',
    'remote Daily', 'remote daily --test --test', 'remote daily --focus=', 'remote daily --focus=/abs',
    'remote daily --focus=../secret', 'remote daily --focus=src//,README.md', 'remote daily --focus=src/,src/',
    'remote daily --focus=src/ src/', 'remote daily --foo', 'remote daily --autonomous=false',
    'remote daily --warm --autonomous', 'remote daily Fix the bug', 'local --test']) {
    assert.throws(() => routeMode(bad))
  }
})

test('routeDecision is local by default and for extensions, headless, commands and missing opt-in', () => {
  const event = { source: 'interactive', text: 'Fix the bug in src/app.js' }
  for (const config of [undefined, null, {}, { mode: 'local' }, { mode: 'status' }, { mode: 'other' }])
    assert.equal(routeDecision(config, event), 'local')
  for (const source of ['extension', 'headless', 'rpc', 'command'])
    assert.equal(routeDecision({ mode: 'remote', target: 'daily' }, { ...event, source }), 'local')
  for (const text of ['/help', '!ls', '   /compact', '  !git status'])
    assert.equal(routeDecision({ mode: 'remote', target: 'daily' }, { source: 'interactive', text }), 'local')
  assert.equal(routeDecision({ mode: 'auto', target: 'daily' }, { source: 'interactive', text: '/help', images: [{}] }), 'local')
  assert.equal(routeDecision({ mode: 'remote', target: 'daily' }, { ...event, command: 'help' }), 'local')
})

test('routeDecision rejects attachments and invalid tasks when routing is opted in', () => {
  const config = { mode: 'remote', target: 'daily' }
  for (const event of [
    { source: 'interactive', text: 'Fix the bug', images: [{}] },
    { source: 'interactive', text: 'Fix the bug', images: 'file' },
    { source: 'interactive', text: 'Fix the bug', attachments: ['a'] },
    { source: 'interactive', text: 'Fix @src/app.js' },
    { source: 'interactive', text: 'See [Image #1] and fix it' },
    { source: 'interactive', text: '   ' },
    { source: 'interactive', text: 'bad\0text' },
    { source: 'interactive', text: 'bad\x1btext' },
    { source: 'interactive', text: 'x'.repeat(16385) },
    { source: 'interactive', text: 42 },
    null,
  ]) assert.equal(routeDecision(config, event), 'reject')
  assert.equal(routeDecision(config, { source: 'interactive', text: 'Fix the bug', images: [], attachments: [] }), 'remote')
})

test('routeDecision remote preserves task exactness and rejects malformed active config', () => {
  const text = '  Fix the  bug in src/app.js\nKeep trailing spaces  '
  const event = Object.freeze({ source: 'interactive', text, images: [] })
  const config = Object.freeze({ mode: 'remote', target: 'daily', autonomous: true, focus: Object.freeze(['src/', 'README.md']) })
  assert.equal(routeDecision(config, event), 'remote')
  assert.equal(routeDecision(config, event), 'remote')
  assert.equal(event.text, text)
  for (const bad of [
    { mode: 'remote' }, { mode: 'auto', target: 'Bad Name' },
    { mode: 'remote', target: 'daily', autonomous: false },
    { mode: 'remote', target: 'daily', warm: true, autonomous: true },
    { mode: 'remote', target: 'daily', focus: 'src/' },
    { mode: 'remote', target: 'daily', focus: ['/abs'] },
  ]) assert.equal(routeDecision(bad, event), 'reject')
})

test('routeDecision auto routes deterministic coding/multi-step tasks, not prose or size', () => {
  const config = { mode: 'auto', target: 'daily' }
  const send = text => routeDecision(config, { source: 'interactive', text })
  for (const text of [
    'Fix the bug in src/app.js',
    'Implement a function that reverses a string and add unit tests',
    'Read package.json, update the test script, then run the tests',
    'First inspect src/routing.js, next refactor its parser, finally run node tests',
    'Refactor the Python module and update README',
  ]) assert.equal(send(text), 'remote', text)
  for (const text of [
    'hello',
    'Write a product announcement for our new coffee machine',
    'Create a class schedule', 'Write a script for a play',
    'First buy milk, then call the plumber, and finally book a taxi',
    'Explain how quicksort works',
    'How does the function in src/app.js work?',
    'A '.repeat(4000) + 'This is a long essay about testing ideas without any code work.',
  ]) assert.equal(send(text), 'local', text.slice(0, 80))
})
