import childProcess from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allowed } from './remote/coding-contract.mjs'

export const approvedModels = allowed

const project = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const limits = { input: 256 * 1024, project: 448 * 1024, stdout: 16 * 1024 * 1024, stderr: 64 * 1024 }
const failure = () => new Error('Pi coding RPC failed.')

function requireValid(condition) {
  if (!condition) throw failure()
}

function matches(model, provider, id) {
  const [expectedProvider, expectedId] = model.split('/')
  return provider === expectedProvider && id === expectedId
}

function result(model, message) {
  requireValid(message.role === 'assistant' && matches(model, message.provider, message.model))
  requireValid(message.stopReason === 'stop' && !message.errorMessage && Array.isArray(message.content))
  const text = message.content.map(block => {
    if (block.type === 'thinking') return ''
    requireValid(block.type === 'text' && typeof block.text === 'string')
    return block.text
  }).join('')
  const { input, output, cost } = message.usage
  requireValid(text.trim() && [input, output].every(n => Number.isSafeInteger(n) && n >= 0))
  const total = cost?.total ?? null
  requireValid(total === null || (Number.isFinite(total) && total >= 0))
  return { text, model, usage: { input, output, cost: total } }
}

// One fresh RPC session. No commands to change models, queue work, or retry.
function protocol(models, prompt, send, finish) {
  const [model] = models
  let expected = 'get_available_models'
  let answer
  let settled = false
  let ended = false
  let turn = false
  let started = false

  function request(type) {
    expected = type
    send({ id: type, type, ...(type === 'prompt' ? { message: prompt } : {}) })
  }

  function inspect(message) {
    requireValid(!message.toolsAdded?.length && !message.toolCalls?.length)
    if (message.role === 'system') return
    if (message.role === 'user') {
      requireValid(message.content.length === 1 && message.content[0].type === 'text' && message.content[0].text === prompt)
      return
    }
    requireValid(message.role === 'assistant' && matches(model, message.provider, message.model))
    requireValid(message.content.every(block => ['text', 'thinking'].includes(block.type)))
  }

  request(expected)
  return event => {
    const { type, data, message } = event
    // Pi can emit run events before acknowledging the prompt. Validate them
    // immediately, but require both a started response and clean settlement.
    if (type === 'response' || (expected && expected !== 'prompt')) {
      requireValid(expected && type === 'response' && event.command === expected && event.id === expected && event.success === true)
      if (expected === 'get_available_models') {
        requireValid(models.every(name => data.models.some(m => matches(name, m.provider, m.id))))
        return prompt === undefined ? finish() : request('get_state')
      }
      if (expected === 'get_state') {
        requireValid(matches(model, data.model.provider, data.model.id) && data.autoCompactionEnabled === false)
        requireValid(!data.sessionFile && !data.isStreaming && !data.messageCount && !data.pendingMessageCount)
        return request('prompt')
      }
      requireValid(data.disposition === 'started')
      expected = null
      if (settled) finish(answer)
      return
    }
    if (ended) {
      requireValid(!settled && type === 'agent_settled' && event.aborted === false)
      settled = true
      if (!expected) finish(answer)
      return
    }
    // Reject unknown events, notably tool calls, retry, compaction and extension UI.
    switch (type) {
      case 'agent_start':
        requireValid(!started)
        started = true
        break
      case 'turn_start':
        requireValid(started && !turn)
        turn = true
        break
      case 'message_start':
      case 'message_end':
        requireValid(turn && !answer)
        inspect(message)
        if (type === 'message_end' && message.role === 'assistant') answer = result(model, message)
        break
      case 'message_update':
        requireValid(turn && !answer && /^(text|thinking)_(start|delta|end)$/.test(event.assistantMessageEvent.type))
        break
      case 'turn_end':
        requireValid(answer && event.toolResults.length === 0)
        inspect(message)
        requireValid(message.stopReason === 'stop')
        break
      case 'agent_end': {
        requireValid(answer && event.willRetry === false && Array.isArray(event.messages))
        event.messages.forEach(inspect)
        requireValid(event.messages.filter(m => m.role === 'user').length === 1 &&
          event.messages.filter(m => m.role === 'assistant').length === 1)
        const final = result(model, event.messages.at(-1))
        requireValid(final.text === answer.text)
        answer = final
        ended = true
        break
      }
      default: throw failure()
    }
  }
}

function exchange(child, models, prompt, signal) {
  return new Promise((resolve, reject) => {
    let stopped = false
    let value, error
    const abort = () => stop(new Error('Pi coding RPC aborted.'))
    const fail = () => stop(failure())
    const timer = setTimeout(() => stop(new Error('Pi coding RPC timed out.')), prompt ? 180_000 : 30_000)
    function stop(reason, result) {
      if (stopped) return
      stopped = true
      value = result
      error = reason
      child.kill('SIGKILL')
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    child.once('close', () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (!stopped || error) reject(error ?? failure())
      else resolve(value)
    })
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', fail)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) return abort()
    let stdout = 0, stderr = 0, pending = ''
    child.stderr.on('data', chunk => {
      stderr += chunk.length
      if (stderr > limits.stderr) fail()
    })
    let receive
    try {
      receive = protocol(models, prompt, command => child.stdin.write(JSON.stringify(command) + '\n'),
        result => stop(null, result))
    } catch { return fail() }
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (stopped) return
      stdout += Buffer.byteLength(chunk)
      if (stdout > limits.stdout) return fail()
      try {
        // Scan each chunk once, even if a broken peer never emits a newline.
        let offset = 0
        for (let end; (end = chunk.indexOf('\n', offset)) !== -1;) {
          receive(JSON.parse(pending + chunk.slice(offset, end)))
          if (stopped) return
          pending = ''
          offset = end + 1
        }
        pending += chunk.slice(offset)
      } catch { fail() }
    })
  })
}

async function invoke(models, prompt, signal) {
  requireValid(signal === undefined || signal instanceof AbortSignal)
  if (signal?.aborted) throw new Error('Pi coding RPC aborted.')
  let root, child
  try {
    const home = userInfo().homedir
    const agent = join(home, '.pi', 'agent')
    const bin = process.env.PI_BIN ?? join(agent, 'bin', 'pi')
    requireValid(isAbsolute(bin))
    const executable = realpathSync(bin)
    requireValid(!executable.startsWith(project + sep))
    root = mkdtempSync('/tmp/pi-coding-')
    const cwd = join(root, 'work')
    const profile = join(root, 'agent')
    mkdirSync(cwd)
    mkdirSync(profile)
    // Only Pi opens its normal login store. Isolate all other settings and resources;
    // RPC set_auto_retry would persist a setting and misses provider-level retries.
    // Pi 1.12 resolves auth relative to --agent-dir, without an independent flag.
    // Never leave a dangling link through which Pi could create a host login file.
    const login = join(agent, 'auth.json')
    if (existsSync(login)) symlinkSync(login, join(profile, 'auth.json'))
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      transport: 'sse', cacheWarming: 'off', compaction: { enabled: false },
    }))
    // The managed Pi launcher needs env node even on Macs without /usr/bin/node.
    const nodeBin = dirname(process.execPath)
    requireValid(!nodeBin.includes(':') && nodeBin !== project && !nodeBin.startsWith(project + sep))
    child = childProcess.spawn(executable, [
      '--mode', 'rpc', '--agent-dir', profile, '--offline', '--no-session', '--no-approve',
      '--no-tools', '--no-extensions', '--no-mcp', '--no-context-files', '--no-skills',
      '--no-prompt-templates', '--no-themes', '--model', models[0],
    ], { cwd, env: { HOME: home, PATH: nodeBin + ':/usr/bin:/bin' }, stdio: 'pipe' })
  } catch {
    throw failure()
  } finally {
    if (root && !child) cleanup(root)
  }
  try {
    return await exchange(child, models, prompt, signal)
  } finally {
    cleanup(root)
  }
}

function cleanup(root) {
  try { rmSync(root, { force: true, recursive: true }) } catch { throw failure() }
}

export async function checkModels(models, { signal } = {}) {
  requireValid(Array.isArray(models) && models.length > 0 && models.length <= approvedModels.length)
  const names = [...models]
  requireValid(names.every(model => approvedModels.includes(model)))
  await invoke(names, undefined, signal)
}

export async function hostModel(model, prompt, { signal, project = false } = {}) {
  requireValid(approvedModels.includes(model) && typeof prompt === 'string' &&
    Buffer.byteLength(prompt) <= (project === true ? limits.project : limits.input) && prompt.trim())
  return invoke([model], prompt, signal)
}
