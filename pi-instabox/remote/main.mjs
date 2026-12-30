// One diagnostic controller. Managed work requires the contained Pi launcher;
// only the offline harness may use the simulator or a test-supplied Pi binary.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { openJournal } from '../jobs.js'
import { digest, publish } from '../storage.js'
import { canAccept, canDispatch } from '../policy.js'
import { createRpc } from './rpc.mjs'
import { codingControl } from './coding-control.mjs'
import { autonomousController } from './autonomous.mjs'
import { route } from './coding-contract.mjs'

const root = process.cwd()
const fixture = (file) => resolve(import.meta.dirname, '../test/fixtures', file)
const fixtureModel = { provider: 'fixture', id: 'mock' }

function startPi({ sessionId, port }, sessions) {
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  const agent = join(home, 'agent')
  for (const path of [cwd, sessions, home, agent]) mkdirSync(path, { mode: 0o700 })
  const env = { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1' }
  const args = ['--mode', 'rpc', '--session-id', sessionId, '--session-dir', sessions]
  if (!port) {
    env.PIIB_SCENARIO = process.env.PIIB_SCENARIO
    return spawn(process.execPath, [fixture('scripted-pi.mjs'), ...args], { cwd, env })
  }
  publish(join(agent, 'models.json'), { providers: { fixture: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'dummy', models: [{ id: 'mock' }],
  } } })
  return spawn(process.env.PI_BIN, [
    ...args, '--offline', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates',
    '--no-themes', '--no-builtin-tools', '--no-mcp', '--model', 'fixture/mock', '-e', fixture('pause.mjs'),
  ], { cwd, env })
}

async function bounded(promise, ms, signal) {
  const timer = new AbortController()
  const timeout = delay(ms, null, { signal: signal ? AbortSignal.any([timer.signal, signal]) : timer.signal })
    .then(() => { throw Error('Controller timeout.') })
  try { return await Promise.race([promise, timeout]) } finally { timer.abort() }
}

async function main() {
  const parent = process.ppid
  const [armed] = await once(process, 'message')
  const { state, input, owner, record, nextCommand } = openJournal(root, process.env.PIIB_EXPECTED)
  const cutoff = performance.now() + (input.deadline - Date.now())
  const guarded = () => process.connected && process.ppid === parent && armed?.type === 'armed' &&
    armed.deadline === input.deadline && Date.now() < input.deadline && performance.now() < cutoff
  const managed = input.mode === 'managed'
  const workspace = input.workspace === true
  const coding = input.coding && codingControl(input.coding, state, record)
  if (coding && (!managed || workspace)) throw Error('Invalid coding mode.')
  const selected = coding ? route(input.coding, 'main') : fixtureModel
  const exact = model => model?.provider === selected.provider && model.id === selected.id
  const sessions = managed ? '/work/sessions' : join(root, 'sessions')
  let scope, child, provider
  try {
    if (process.env.PIIB_MANAGED !== (managed ? '1' : undefined) || !guarded()) throw Error('Invalid launch.')
    if (managed) {
      const { startManaged } = await import('./managed.mjs')
      if (!guarded()) throw Error('Lost guard.')
      if (input.coding?.autonomous) provider = autonomousController(root, input, state, record)
      scope = await startManaged(input)
      child = scope.child
    } else child = startPi(input, sessions)
  } catch {
    record('blocked', { execution: 'blocked' })
    return
  }
  const closed = new Promise((resolve) => child.once('close', () => resolve(true)))
  let fault = false, turn, control, steering, answering, cancelling
  function observe(event) {
    if (turn.settled) throw Error('Event after settlement.')
    if (coding && event.type.startsWith('piib_')) return coding.event(event)
    if (event.type === 'extension_ui_request') {
      if (event.method === 'notify') {
        // The test extension emits this marker only AFTER its confirm returns.
        // An RPC write is not an acknowledgement, nor is a generic notification.
        if (answering && event.message === (answering.command.confirmed ? 'piib:confirmed' : 'piib:denied')) {
          state.decision = null
          state.execution = 'running'
          answering.update('observed')
          answering = undefined
        }
        return
      }
      if (control || event.method !== 'confirm' || typeof event.id !== 'string' || !event.id || event.id.length > 128 ||
        event.title !== 'InstaBox fixture' || event.message !== 'Continue offline fixture?' ||
        event.timeout !== undefined || state.decision) throw Error('Unsupported fixture dialog.')
      record('decision', { execution: 'waiting', decision: { id: event.id, expires: input.deadline } },
        { decisionId: event.id })
    } else if (event.type === 'message_end') {
      const { role, content, stopReason } = event.message
      if (role === 'assistant') turn.finalOK = turn.seen && stopReason === 'stop'
      if (role === 'user') {
        turn.finalOK = false
        const text = Array.isArray(content) && content.length === 1 && content[0].type === 'text' ? content[0].text : content
        if (!turn.seen && text === turn.text) turn.seen = true
        else if (turn.seen && steering && text === steering.command.text) {
          steering.update('delivered')
          steering = undefined
        } else throw Error('Unbound user message.')
      }
    } else if (event.type === 'agent_settled') {
      turn.settled = true
      if (event.aborted !== false) turn.finalOK = false
    }
  }
  function onEvent(event) {
    if (fault || cancelling || !guarded()) return
    if (!(coding && event.type?.startsWith('piib_')) && !['extension_ui_request', 'message_end', 'agent_settled'].includes(event.type)) return
    if (event.type === 'extension_ui_request' && !['confirm', 'notify', 'select', 'input', 'editor'].includes(event.method)) return
    if (!turn || turn.settled) {
      if (workspace && !(event.type === 'extension_ui_request' && event.method === 'notify')) fault = true
      return
    }
    // Accepted is immutable across turns. Buffer against THIS prompt's reply
    // and session recheck, including a whole fast turn in the same pipe read.
    if (!turn.early) observe(event)
    else if (turn.early.length < 16) turn.early.push(event)
    else fault = true
  }
  const rpc = createRpc(child, { onEvent, onError: () => { fault = true }, timeoutMs: managed || input.port ? 15_000 : 1500 })
  const lost = new AbortController()
  function checkGuard() {
    if (!guarded()) {
      lost.abort()
      if (!cancelling) rpc.close()
    }
  }
  process.once('disconnect', checkGuard)
  const watch = setInterval(checkGuard, 250)
  function requirePeer() {
    if (!guarded() || fault || lost.signal.aborted) throw Error('Lost peer.')
  }
  function ask(type, data) {
    requirePeer()
    return rpc.request({ type, id: randomUUID(), ...data })
  }
  const matches = (s) => s.sessionId === state.sessionId && exact(s.model) && dirname(s.sessionFile) === sessions
  const sameSession = (s) => matches(s) && s.sessionFile === state.sessionFile
  async function recheck() {
    const snapshot = await ask('get_state')
    await setImmediate() // service guard disconnect/pipe errors before committing
    requirePeer()
    return snapshot
  }
  async function requireIdle() {
    const s = await recheck()
    if (!sameSession(s) || s.isStreaming !== false || s.pendingMessageCount !== 0 || s.isCompacting === true ||
      !Number.isSafeInteger(s.messageCount) || s.messageCount < 1) throw Error('Lost idle session.')
  }
  async function startTurn(text) {
    const rpcId = randomUUID()
    if (control) {
      control.receipt.rpcId = rpcId
      control.receipt.textDigest = digest(text)
      control.update('dispatching', { execution: 'dispatching', idleSince: undefined })
      await requireIdle() // Pi may have changed while idle. Do not write a prompt until rechecked.
    } else record('dispatching', { execution: 'dispatching', rpcId })
    turn = { text, seen: false, finalOK: false, settled: false, early: [] }
    const reply = await ask('prompt', { id: rpcId, message: text })
    const disposition = reply?.disposition
    if (!['started', 'queued', 'handled'].includes(disposition)) throw Error('Missing prompt disposition.')
    if (control) control.receipt.disposition = disposition
    else record('prompt-' + disposition, { disposition })
    if (disposition !== 'started') {
      const execution = disposition === 'queued' ? 'pending-delivery' : 'handled-without-result'
      if (control) control.update(execution, { execution })
      else record(execution, { execution })
      return false
    }
    const active = await recheck()
    if (!canAccept({
      dispatching: state.execution === 'dispatching', started: disposition === 'started',
      sessionMatches: sameSession(active) && (!workspace || active.pendingMessageCount === 0),
      guardArmed: guarded() && !fault && !lost.signal.aborted,
    })) throw Error('Unconfirmed prompt.')
    if (control) control.update('started', { execution: 'running' })
    else record('accepted', { execution: 'running', accepted: { rpcId, sessionId: active.sessionId,
      attempt: state.attempt, epoch: state.epoch, disposition: 'started', at: Date.now() } })
    for (const event of turn.early) observe(event)
    turn.early = null
    return true
  }
  async function dispatch(entry) {
    const { command, receipt, update } = entry
    if (coding) return coding.answer(entry, rpc)
    if (command.kind === 'steer' && !steering) {
      steering = entry
      receipt.rpcId = randomUUID()
      receipt.textDigest = digest(command.text)
      update('dispatching')
      const reply = await ask('steer', { id: receipt.rpcId, message: command.text })
      if (reply?.disposition !== 'queued') throw Error('Unconfirmed steer.')
      if (steering) update('queued') // delivery can precede the RPC response
    } else if (command.kind === 'answer' && !answering && state.decision?.id === command.decisionId &&
      typeof command.confirmed === 'boolean') {
      answering = entry
      receipt.rpcId = command.decisionId
      update('dispatching')
      requirePeer()
      await rpc.send({ type: 'extension_ui_response', id: command.decisionId, confirmed: command.confirmed })
    } else update('rejected')
  }
  async function cancel(entry) {
    provider?.stop()
    cancelling = entry
    const { receipt, update } = entry
    receipt.clearId = randomUUID()
    receipt.rpcId = randomUUID()
    update('dispatching', { idleSince: undefined })
    // Pi's abort can *continue* queued messages. Never send it after an
    // ambiguous clear. Escalate to owned process stop on either RPC stall.
    const grace = managed ? 15_000 : 1000
    const queue = await bounded(ask('clear_queue', { id: receipt.clearId }), grace, lost.signal)
    if (!Array.isArray(queue?.steering) || !Array.isArray(queue.followUp) || queue.followUp.length ||
      queue.steering.length !== (steering ? 1 : 0) || (steering && queue.steering[0] !== steering.command.text))
      throw Error('Unconfirmed queue clear.')
    steering?.update('cleared')
    steering = undefined
    receipt.queueCleared = true
    update('queue-cleared')
    await bounded(ask('abort', { id: receipt.rpcId }), grace, lost.signal)
    receipt.abortAck = true
    update('acknowledged')
  }
  async function stop() {
    // An ambiguous clear must not reach Pi's cooperative EOF shutdown first.
    const force = cancelling && !cancelling.receipt.queueCleared
    if (!force) rpc.close()
    let stopped = true, quiet = true
    if (managed) {
      try { stopped = await bounded(scope.stop(), 10_000) } catch { stopped = false }
      if (force) rpc.close()
      try { quiet = await bounded(scope.quiescent(), 5000) } catch { quiet = false }
    } else if (force || !await bounded(closed, cancelling ? 500 : 2000).catch(() => false)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      if (force) rpc.close()
    }
    const ended = await bounded(closed, 2000).catch(() => false)
    if (!ended) {
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy()
      child.unref()
    }
    return ended && stopped === true && quiet === true
  }
  try {
    requirePeer()
    if (managed) {
      if (typeof scope.stop !== 'function' || typeof scope.quiescent !== 'function') throw Error('Missing containment.')
      await bounded(scope.ready(), 30_000, lost.signal)
    }
    const available = await ask('get_available_models')
    if (!Array.isArray(available.models) || (!coding && (available.models.length !== 1 || !exact(available.models[0]))))
      throw Error('Unexpected models.')
    await ask('set_model', { provider: selected.provider, modelId: selected.id })
    const commands = await ask('get_commands')
    if (coding) coding.preflight(available.models, commands.commands)
    else if (!Array.isArray(commands.commands) || commands.commands.length) throw Error('Unexpected commands.')
    const before = await ask('get_state')
    if (!matches(before) || !canDispatch({
      claimed: owner.envelopeDigest === state.envelopeDigest,
      currentAttempt: state.attempt === owner.attempt, currentEpoch: state.epoch === owner.epoch,
      pristine: before.messageCount === 0 && before.isStreaming === false && before.pendingMessageCount === 0,
      guardArmed: guarded(),
    })) throw Error('Invalid preflight.')
    record('ready', { execution: 'ready', sessionFile: before.sessionFile, mainPid: child.pid })
    if (!await startTurn(input.task)) return
    for (;;) {
      requirePeer()
      if (turn?.settled) {
        // Settlement is not verification. The host must check the sealed tree.
        const complete = turn.seen && turn.finalOK && !state.decision && !steering && !answering &&
          (!coding || (!!state.review && !state.inference))
        if (!workspace || !complete) {
          const execution = complete ? 'settled' : 'incomplete'
          if (control) control.update(execution, { execution })
          else record(execution, { execution })
          return
        }
        await requireIdle()
        // Publish the receipt, turn number and admission together; never open
        // the inbox just because Pi emitted agent_settled.
        const idleSince = Date.now()
        requirePeer()
        if (control) control.receipt.status = 'settled'
        record('turn-settled', { execution: 'idle', turn: (state.turn ?? 0) + 1, idleSince },
          control ? { commandId: control.receipt.id } : {})
        turn = control = undefined
      }
      const entry = nextCommand() ?? provider?.next()
      if (!entry) await delay(turn ? 15 : 500, undefined, { signal: lost.signal })
      else if (entry.command.kind === 'cancel') return await cancel(entry)
      else if (turn) await dispatch(entry)
      else {
        control = entry
        if (entry.command.kind === 'close') {
          entry.update('dispatching', { execution: 'dispatching', idleSince: undefined })
          await requireIdle()
          return entry.update('closed', { execution: 'settled' })
        }
        if (entry.command.kind !== 'continue') throw Error('Unexpected idle command.')
        if (!await startTurn(entry.command.text)) return
      }
    }
  } catch {
    if (cancelling) cancelling.update('rpc-unknown')
    else {
      const execution = state.execution === 'staged' ? 'blocked' : 'unknown'
      for (const entry of [control, answering, steering]) entry?.update('unknown')
      record(execution, { execution }) // never resend an ambiguous write
    }
  } finally {
    provider?.stop()
    clearInterval(watch)
    process.off('disconnect', checkGuard)
    const stopped = await stop().catch(() => false)
    if (cancelling) {
      for (const entry of [control, answering, steering]) entry?.update('unknown')
      if (stopped && guarded()) cancelling.update('stopped') // guard still has to confirm scope exit
      else cancelling.update('stop-unconfirmed', { execution: 'stop-unconfirmed' })
    } else if (!stopped) record('stop-unconfirmed', { execution: 'stop-unconfirmed' })
  }
}

try { await main() } finally { if (process.connected) process.disconnect() }
