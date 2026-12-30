// Diagnostic v1 protocol. Only the controller writes the journal; viewers
// publish immutable command files and never get access to Main's pipes.
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { canContinue, canControl } from './policy.js'
import { digest, publish } from './storage.js'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const identity = ['version', 'jobId', 'attempt', 'epoch', 'sessionId', 'envelopeDigest']
const matches = (binding, record) => identity.every((k) => binding[k] != null && binding[k] === record[k])
const data = (path) => JSON.parse(readFileSync(path, 'utf8'))
const optional = (path) => {
  try { return data(path) } catch (e) { if (e.code !== 'ENOENT') throw e }
}

export function isTaskText(text) {
  return typeof text === 'string' && text.trim().length > 0 && !/^[\s]*[!/@]/.test(text) &&
    !text.includes('\0') && Buffer.byteLength(text) <= 16_384
}

const maxCommands = 16
const maxInboxBytes = 102400
const maxProjectInboxBytes = 300 * 1024
const inboxLimit = contract => contract === 'project' ? maxProjectInboxBytes : maxInboxBytes
function validAction(action, envelope = false, contract) {
  const { kind, text, decisionId, confirmed } = action ?? {}
  const fields = kind === 'model' ? ['kind', 'text', 'decisionId'] :
    kind === 'cancel' || kind === 'close' ? ['kind'] :
    kind === 'steer' || kind === 'continue' ? ['kind', 'text'] : ['kind', 'decisionId', 'confirmed']
  if (envelope) fields.push(...identity, 'lease', 'expectedRevision', 'id')
  if (!action || Object.keys(action).length !== fields.length || !fields.every((field) => Object.hasOwn(action, field)))
    return false
  if (kind === 'cancel' || kind === 'close') return true
  if (kind === 'model') return typeof decisionId === 'string' && uuid.test(decisionId) &&
    typeof text === 'string' && text.isWellFormed() && !!text.trim() && !text.includes('\0') &&
    Buffer.byteLength(text) <= (contract === 'project' ? 128 * 1024 : 12 * 1024)
  if (kind === 'steer' || kind === 'continue') return isTaskText(text)
  return kind === 'answer' && typeof confirmed === 'boolean' && typeof decisionId === 'string' &&
    decisionId.length > 0 && decisionId.length <= 128
}

// Check both before inbox publication and again in the exclusive controller.
// A follow-up is a new prompt, never steering for an in-flight turn.
export function mayContinue(state) {
  return canContinue({
    workspace: state.workspace === true, accepted: state.accepted?.disposition === 'started',
    idle: state.execution === 'idle', noDecision: !state.decision, guardOpen: !state.guard,
    withinDeadline: Date.now() + (state.machineId ? 60_000 : 0) < state.deadline,
    capacity: state.commands.length < maxCommands,
  })
}

function openFor(state, kind, text) {
  if (kind === 'model') return state.diagnostic === false && state.execution === 'running' && !!state.inference && !!state.accepted &&
    (state.inference.role === 'implementer' || Buffer.byteLength(text) <= 12 * 1024)
  if (state.diagnostic === false && kind !== 'cancel') return false
  if (kind === 'continue') return mayContinue(state)
  if (state.workspace === true && state.execution === 'idle')
    return ['close', 'cancel'].includes(kind) && !!state.accepted && !state.decision
  return ['running', 'waiting'].includes(state.execution) && kind !== 'close'
}

export function stageJob(dir, task, { port, lifetimeMs = 60_000, workspace = false } = {}) {
  if (typeof workspace !== 'boolean') throw Error('Invalid workspace option.')
  if (!isTaskText(task)) throw Error('Expected plain fixture text.')
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    throw Error('Invalid loopback port.')
  if (!Number.isInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 120_000)
    throw Error('Invalid diagnostic lifetime.')
  const binding = { version: 1, jobId: randomUUID(), attempt: 1, epoch: randomUUID(), sessionId: randomUUID() }
  const lease = randomUUID()
  const envelope = {
    ...binding, task, taskDigest: digest(task), leaseDigest: digest(lease), port,
    deadline: Date.now() + lifetimeMs, ...(workspace && { workspace: true }),
  }
  mkdirSync(dir, { mode: 0o700 })
  mkdirSync(join(dir, 'inbox'), { mode: 0o700 })
  publish(join(dir, 'input.json'), envelope)
  return { ...binding, envelopeDigest: digest(JSON.stringify(envelope)), lease }
}

export function readEnvelope(dir, expected) {
  const bytes = readFileSync(join(dir, 'input.json'))
  if (digest(bytes) !== expected) throw Error('Staged job changed.')
  const input = JSON.parse(bytes)
  if ((input.workspace !== undefined && input.workspace !== true) || !Number.isSafeInteger(input.deadline) ||
      !isTaskText(input.task) || digest(input.task) !== input.taskDigest)
    throw Error('Invalid job envelope.')
  return input
}

// Other managed envelope fields are private, not journal/UI data.
function snapshotIdentity(input) {
  const { profileDigest, imageDigest, inputDigest, machineId, tag } = input
  const fields = { profileDigest, imageDigest, inputDigest, machineId, tag }
  if (input.mode === undefined && Object.values(fields).every((v) => v === undefined)) return {}
  if (input.mode !== 'managed' || Object.values(fields).some((v) => typeof v !== 'string' || !v || v.length > 256))
    throw Error('Invalid managed job identity.')
  return fields
}

// The diagnostic never reclaims an attempt, even after a clean exit. The
// guard and journal use separate files so SIGKILL cannot require a restart.
export function claimJob(dir, expected) {
  const input = readEnvelope(dir, expected)
  if (input.deadline <= Date.now()) throw Error('Expired job.')
  try {
    const { version, jobId, sessionId, epoch, attempt, deadline } = input
    publish(join(dir, 'owner.json'), {
      version, jobId, sessionId, epoch, attempt, deadline, taskDigest: input.taskDigest,
      envelopeDigest: expected, ...snapshotIdentity(input),
    })
    return input
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    if (data(join(dir, 'owner.json')).envelopeDigest !== expected) throw Error('Conflicting job owner.')
    return null
  }
}

export function openJournal(dir, expected) {
  const input = readEnvelope(dir, expected)
  const owner = data(join(dir, 'owner.json'))
  if (!matches({ ...input, envelopeDigest: expected }, owner) || owner.deadline !== input.deadline)
    throw Error('Attempt does not own this envelope.')
  const { version, jobId, attempt, epoch, sessionId, taskDigest, deadline } = input
  const state = {
    version, jobId, attempt, epoch, sessionId, taskDigest, deadline, envelopeDigest: expected, ...snapshotIdentity(input),
    pid: process.pid, diagnostic: !input.coding, ...(input.workspace && { workspace: true }), revision: 0, execution: 'staged', events: [], commands: [],
  }
  const file = join(dir, 'journal.json')
  publish(file, state) // second exclusive fence, before spawning Pi
  function record(type, changes = {}, refs = {}) {
    if (state.revision >= 128) throw Error('Diagnostic journal full.')
    Object.assign(state, changes)
    state.events.push({ seq: ++state.revision, at: Date.now(), type, ...refs })
    publish(file, state, true)
  }
  function nextCommand() {
    const inbox = join(dir, 'inbox')
    const ids = readdirSync(inbox).filter((id) => uuid.test(id) && !state.commands.some((item) => item.id === id))
    if (!ids.length) return
    if (ids.length > maxCommands + 1) throw Error('Diagnostic inbox full.')
    const contract = input.coding?.contract
    const autonomous = input.coding?.autonomous === true
    const pending = ids.map((id) => {
      const file = join(inbox, id), info = lstatSync(file)
      if (!info.isFile() || info.size > inboxLimit(contract)) throw Error('Invalid inbox record.')
      const raw = readFileSync(file)
      let command
      try { command = JSON.parse(raw) } catch {}
      const valid = !(autonomous && command?.kind === 'model') &&
        validAction(command, true, contract) && command.id === id && matches(state, command) && canControl({
        currentAttempt: command.attempt === attempt,
        currentEpoch: command.epoch === epoch,
        currentRevision: command.expectedRevision === state.revision,
        open: openFor(state, command.kind, command.text) && Date.now() < deadline,
        leaseMatches: typeof command.lease === 'string' && digest(command.lease) === input.leaseDigest,
      })
      return { id, command, valid, hash: digest(raw) }
    })
    // A valid cancel wins a same-revision race. Reserve a final command slot
    // and close admission in the SAME durable write as its intent.
    const cancel = pending.find((e) => e.valid && e.command.kind === 'cancel')
    const stop = cancel ?? pending.find(e => e.valid && e.command.kind === 'close')
    if (!stop && state.commands.length >= maxCommands) return
    const { id, command, valid, hash } = stop ?? pending[0]
    const receipt = { id, digest: hash, kind: valid ? command.kind : 'invalid', status: 'intent' }
    state.commands.push(receipt)
    function update(status, changes) {
      receipt.status = status
      record('command-' + status, changes, { commandId: id })
    }
    if (!valid) { update('rejected'); return }
    receipt.expectedRevision = command.expectedRevision
    // Close idle admission in the intent write itself, before the async Pi
    // readback. A second viewer must never see an idle, already-claimed turn.
    const transition = cancel ? { execution: 'stopping', decision: null } :
      stop ? { execution: 'closing', idleSince: undefined } :
      command.kind === 'continue' ? { execution: 'dispatching', idleSince: undefined } : {}
    update('intent', transition)
    return { command, receipt, update }
  }
  return { state, input, owner, record, nextCommand }
}

// Viewer reads are side-effect free. A guard failure overrides the last live
// state but does not turn an uncertain RPC send into a negative receipt.
export function viewJob(dir, binding, after = 0) {
  const guard = optional(join(dir, 'guard.json'))
  let state = optional(join(dir, 'journal.json'))
  if (guard && (!guard.binding || !matches(binding, guard.binding))) throw Error('Guard identity mismatch.')
  if (!state) {
    const owner = optional(join(dir, 'owner.json'))
    if (!owner) return null
    // A launch may have died between claiming and the controller's first write.
    // No new launch is permitted, and ownership alone cannot prove liveness.
    state = { ...owner, pid: guard?.pid, diagnostic: !readEnvelope(dir, binding.envelopeDigest).coding, execution: 'unknown', revision: 0, events: [], commands: [] }
  }
  if (!matches(binding, state)) throw Error('Job binding mismatch.')
  if (guard && (guard.pid !== state.pid || guard.deadline !== state.deadline)) throw Error('Guard identity mismatch.')
  const cancel = state.commands.find((item) => item.kind === 'cancel')
  if (guard && (cancel || guard.state !== 'exited')) {
    // Cancellation needs BOTH the controller's stop receipt and the independent
    // guard's final group/scope report. Neither RPC abort nor exit alone suffices.
    if (cancel) {
      const stopped = state.execution === 'stopping' && cancel.status === 'stopped' && guard.state === 'exited'
      state.execution = cancel.status = stopped ? 'cancelled' : 'stop-unconfirmed'
    } else if (state.execution !== 'stop-unconfirmed') state.execution = guard.state
    const type = cancel ? state.execution : 'guard-' + guard.state
    state.events.push({ seq: ++state.revision, at: guard.reportedAt, type })
    for (const item of state.commands) {
      if (['intent', 'dispatching', 'queued', 'started'].includes(item.status)) item.status = 'unknown'
    }
  }
  delete state.projectTests
  if (guard) {
    if (Object.hasOwn(guard, 'projectTests')) state.projectTests = guard.projectTests
    // Inbox publication can race the final turn. No controller can acknowledge
    // a late file now, and file presence alone cannot prove RPC delivery.
    for (const id of readdirSync(join(dir, 'inbox'))) {
      if (uuid.test(id) && !state.commands.some((item) => item.id === id))
        state.commands.push({ id, status: cancel ? 'rejected' : 'unknown' })
    }
  }
  if (!Number.isSafeInteger(after) || after < 0 || after > state.revision ||
    state.events.length !== state.revision || state.events.some((event, i) => event.seq !== i + 1))
    throw Error('Journal gap or invalid cursor; fetch a fresh snapshot.')
  return { ...state, guard: guard?.state, events: state.events.slice(after) }
}

export function submit(dir, binding, expectedRevision, action, id = randomUUID()) {
  if (typeof id !== 'string' || !uuid.test(id) || !Number.isSafeInteger(expectedRevision)) throw Error('Invalid control identity.')
  let contract
  if (action?.kind === 'model') {
    const coding = readEnvelope(dir, binding.envelopeDigest).coding
    if (coding?.autonomous === true) throw Error('Invalid control.')
    contract = coding?.contract
  }
  if (!validAction(action, false, contract)) throw Error('Invalid control.')
  const { kind, text, decisionId, confirmed } = action
  const command = { ...binding, id, expectedRevision, kind }
  if (kind === 'steer' || kind === 'continue') command.text = text
  if (kind === 'model') Object.assign(command, { decisionId, text })
  if (kind === 'answer') Object.assign(command, { decisionId, confirmed })
  if (kind === 'model' && Buffer.byteLength(JSON.stringify(command)) > inboxLimit(contract)) throw Error('Invalid control.')
  const file = join(dir, 'inbox', id)
  const snapshot = viewJob(dir, binding)
  const duplicate = () => {
    if (readFileSync(file, 'utf8') !== JSON.stringify(command)) throw Error('Command ID reused with changed bytes.')
    return id
  }
  if (optional(file)) return duplicate()
  if (kind === 'model' && (snapshot?.inference?.id !== decisionId || expectedRevision !== snapshot?.revision))
    throw Error('Stale model request.')
  if (!snapshot || snapshot.guard || !openFor(snapshot, kind, text) || Date.now() >= snapshot.deadline)
    throw Error('Job is not open for controls.')
  if (snapshot.commands.length >= maxCommands) {
    if (kind !== 'cancel' && kind !== 'close') throw Error('Diagnostic command limit reached.')
    const input = readEnvelope(dir, binding.envelopeDigest)
    if (expectedRevision !== snapshot.revision || typeof binding.lease !== 'string' || digest(binding.lease) !== input.leaseDigest)
      throw Error('Invalid final stop command.')
  }
  try { publish(file, command) } catch (e) {
    if (e.code === 'EEXIST') return duplicate()
    throw e
  }
  return id
}
