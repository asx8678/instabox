import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { approvedModels, checkModels, hostModel } from '../coding-provider.js'

const model = 'openai-codex/gpt-6.3-astra'
const prompt = 'Fix it.\n{"type":"prompt"} 🐈'
const spawn = childProcess.spawn

// An offline child speaking Pi's JSONL protocol. Never launch Pi, even on failure.
const fake = `
const scenario = process.argv[1]
const models = JSON.parse(process.argv[2]).map(name => {
  const [provider, id] = name.split('/')
  return { provider, id }
})
const send = event => console.log(JSON.stringify(event))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { type, id, message } = JSON.parse(line)
  const reply = data => send({ type: 'response', command: type, id, success: true, data })
  if (scenario === 'hang') return
  if (scenario === 'malformed') return console.log('private diagnostic')
  if (scenario === 'closed') return process.exit(2)
  if (scenario === 'stderr') return process.stderr.write('x'.repeat(65537))
  if (scenario === 'stdout') return process.stdout.write('x'.repeat(17 * 1024 * 1024))
  if (type === 'get_available_models') return reply({ models: scenario === 'missing' ? models.slice(0, -1) : models })
  if (type === 'get_state') return reply({ model: models[scenario === 'wrong selection' ? 1 : 0], autoCompactionEnabled: false })
  if (type !== 'prompt' || message !== process.argv[3]) return process.exit(3)
  if (scenario === 'failure') return send({ type: 'response', command: type, id, success: false, error: 'private diagnostic' })
  const ack = () => reply({ disposition: scenario.endsWith('queued') ? 'queued' : 'started' })
  if (!scenario.startsWith('late')) ack()
  send({ type: 'agent_start' })
  send({ type: 'turn_start' })
  if (scenario === 'retry') send({ type: 'auto_retry_start' })
  if (scenario === 'execution') send({ type: 'tool_execution_start' })
  if (scenario === 'delta') send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta' } })
  const user = { role: 'user', content: [{ type: 'text', text: scenario === 'changed prompt' ? 'different' : message }] }
  const assistant = {
    role: 'assistant', provider: scenario === 'provider' ? 'other' : models[0].provider,
    model: scenario === 'model' ? models[1].id : models[0].id,
    content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'done 🐈' }],
    stopReason: scenario === 'truncated' ? 'length' : 'stop',
    usage: { input: scenario === 'usage' ? -1 : 2, output: 4, cost: scenario === 'free' ? undefined : { total: 0.05 } },
  }
  if (scenario === 'tool') assistant.content.push({ type: 'toolCall' })
  const system = { role: 'system', content: 'fixture' }
  for (const message of [system, user, assistant]) {
    send({ type: 'message_start', message })
    if (message === user && scenario === 'late') ack()
    if (message === assistant) {
      for (const type of ['text_start', 'text_delta', 'text_end']) {
        send({ type: 'message_update', assistantMessageEvent: { type } })
      }
    }
    send({ type: 'message_end', message })
  }
  send({ type: 'turn_end', message: assistant, toolResults: [] })
  if (scenario === 'final') assistant.model = 'fallback'
  const users = scenario === 'missing user' ? [] : scenario === 'extra user' ? [user, user] : [user]
  send({ type: 'agent_end', messages: [system, ...users, assistant], willRetry: scenario === 'willRetry' })
  send({ type: 'agent_settled', aborted: scenario === 'aborted' })
  if (scenario.startsWith('late settled')) ack()
})
`

function fixture(t) {
  const original = process.env.PI_BIN
  process.env.PI_BIN = process.execPath
  const calls = []
  t.after(() => {
    if (original === undefined) delete process.env.PI_BIN
    else process.env.PI_BIN = original
    for (const { cwd, profile } of calls) {
      assert.equal(existsSync(cwd), false)
      assert.equal(existsSync(profile), false)
    }
  })
  let scenario = 'ok'
  t.mock.method(childProcess, 'spawn', (binary, args, options) => {
    const profile = args[args.indexOf('--agent-dir') + 1]
    const settings = JSON.parse(readFileSync(join(profile, 'settings.json'), 'utf8'))
    const commands = []
    const child = spawn(process.execPath, ['-e', fake, scenario, JSON.stringify(approvedModels), prompt], options)
    const write = child.stdin.write.bind(child.stdin)
    child.stdin.write = line => {
      commands.push(JSON.parse(line))
      return write(line)
    }
    calls.push({ binary, args, profile, settings, commands, child, ...options })
    return child
  })
  return { calls, set: value => { scenario = value } }
}

test('exact immutable allowlist; reject invalid requests and untrusted executables before spawn', async t => {
  const { calls } = fixture(t)
  assert.ok(Object.isFrozen(approvedModels))
  assert.deepEqual(approvedModels, [model, 'openai-codex/gpt-6.2-astra', 'openai-codex/gpt-6.2-sol', 'openai-codex/gpt-6-sol'])
  for (const name of ['gpt-6.3-astra', model + ':high', model + ' ', '*', null]) {
    await assert.rejects(checkModels([model, name]))
    await assert.rejects(hostModel(name, prompt))
  }
  for (const input of ['', '  ', null, '🐈'.repeat(65537)]) await assert.rejects(hostModel(model, input))
  await assert.rejects(checkModels([]))
  await assert.rejects(hostModel(model, prompt, { signal: AbortSignal.abort() }), /aborted/)
  for (const path of ['pi', './bin/pi', import.meta.filename]) {
    process.env.PI_BIN = path
    await assert.rejects(checkModels([model]))
  }
  assert.equal(calls.length, 0)
})

test('preflight checks every exact model without inference', async t => {
  const { calls, set } = fixture(t)
  await checkModels(approvedModels)
  set('missing')
  await assert.rejects(checkModels(approvedModels))
  assert.equal(calls.length, 2)
  for (const call of calls) assert.deepEqual(call.commands.map(c => c.type), ['get_available_models'])
})

test('isolated RPC session sends one prompt and returns only assistant text and usage', async t => {
  const { calls, set } = fixture(t)
  for (const cost of [0.05, null]) {
    if (cost === null) set('free')
    assert.deepEqual(await hostModel(model, prompt), { text: 'done 🐈', model, usage: { input: 2, output: 4, cost } })
  }
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].cwd, calls[1].cwd)
  for (const { args, commands, cwd, env, settings } of calls) {
    assert.notEqual(cwd, process.cwd())
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH'])
    assert.equal(env.PATH, dirname(process.execPath) + ':/usr/bin:/bin')
    assert.equal(args[args.indexOf('--model') + 1], model)
    assert.equal(args[args.indexOf('--mode') + 1], 'rpc')
    for (const flag of ['--offline', '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills',
      '--no-approve', '--no-prompt-templates', '--no-themes', '--no-context-files']) assert.ok(args.includes(flag))
    assert.deepEqual(settings.retry, { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } })
    assert.equal(settings.cacheWarming, 'off')
    assert.equal(settings.transport, 'sse')
    assert.equal(settings.compaction.enabled, false)
    assert.deepEqual(commands.map(c => c.type), ['get_available_models', 'get_state', 'prompt'])
    assert.equal(commands[2].message, prompt)
  }
})

test('prompt acknowledgement may follow run events but is mandatory even after settlement', async t => {
  const { set } = fixture(t)
  for (const scenario of ['late', 'late settled']) {
    set(scenario)
    assert.equal((await hostModel(model, prompt)).text, 'done 🐈')
  }
  set('late settled queued')
  await assert.rejects(hostModel(model, prompt), /RPC failed/)
})

test('fails closed without retry, fallback, tools, or raw diagnostics', async t => {
  const { calls, set } = fixture(t)
  for (const scenario of ['changed prompt', 'missing user', 'extra user', 'wrong selection', 'provider', 'model',
    'final', 'queued', 'execution', 'delta', 'tool',
    'retry', 'willRetry', 'truncated', 'aborted', 'usage', 'failure', 'malformed', 'closed', 'stderr', 'stdout']) {
    set(scenario)
    const before = calls.length
    await assert.rejects(hostModel(model, prompt), { message: 'Pi coding RPC failed.' }, scenario)
    assert.equal(calls.length, before + 1)
    const prompts = calls.at(-1).commands.filter(c => c.type === 'prompt')
    assert.ok(prompts.length <= 1)
    if (scenario === 'wrong selection') assert.equal(prompts.length, 0)
  }
})

test('abort and deadline kill even a silent child before cleanup', async t => {
  const { calls, set } = fixture(t)
  set('hang')
  const controller = new AbortController()
  const pending = hostModel(model, prompt, { signal: controller.signal })
  controller.abort('private diagnostic')
  await assert.rejects(pending, /aborted/)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timeout = checkModels([model])
  t.mock.timers.tick(30_001)
  await assert.rejects(timeout, /timed out/)
  for (const { child } of calls) assert.equal(child.signalCode, 'SIGKILL')
})
