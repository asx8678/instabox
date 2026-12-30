// Mac-side projections. Never render an arbitrary remote record, prompt, RPC
// message or provider error as an operator question or accepted receipt.
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { digest, publish } from './storage.js'
import { chunkSize, facts, hash, idFields, same, uuid, validArchive } from './protocol.js'
import { unpackInput } from './transfer.js'
import { makePatch } from './review.js'
import { localReview } from './pilot.js'
import { mayContinue } from './jobs.js'
import { validTestReceipt } from './remote/test-receipt.mjs'
import { idleSeconds } from './policy.js'

export function optional(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch (e) { if (e.code !== 'ENOENT') throw e }
}
export function once(file, record) {
  try { publish(file, record) }
  catch (e) {
    if (e.code !== 'EEXIST' || JSON.stringify(optional(file)) !== JSON.stringify(record))
      throw Error('Local job receipt conflict; reconcile without retrying.')
  }
}
export function check(ok, message = 'Unexpected worker evidence; reconcile without retrying.') {
  if (!ok) throw Error(message)
}
const label = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : 'unknown'
const closed = new Set(['exited', 'interrupted', 'expired'])

// A turn label alone is not evidence of a completed follow-up. The command
// list is cumulative even when the event reader has acknowledged a prefix.
function checkIdle(state, input) {
  const { accepted, commands, decision, idleSince, turn } = state
  check(accepted && !decision && Number.isSafeInteger(idleSince) && idleSince >= accepted.at && idleSince < input.deadline)
  const rpcIds = new Set([accepted.rpcId]), ids = new Set()
  for (const c of commands) {
    if (c.kind !== 'continue') continue
    check(c.status === 'settled' && c.disposition === 'started' && hash(c.textDigest) &&
      uuid(c.id) && !ids.has(c.id) && uuid(c.rpcId) && !rpcIds.has(c.rpcId))
    ids.add(c.id)
    rpcIds.add(c.rpcId)
  }
  check(turn === rpcIds.size)
}

// A sealed archive is useful for forensics even when the verifier vetoes it.
// Never arm automatic review from a negative or absent verdict. A positive
// journal claim must still pass independent host verification in codingReview.
function codingBlocker(input, binding, { review, projectTests }, result) {
  const { coding } = input
  if (review?.verdict === 'REJECT') return 'Independent verifier rejected the change.'
  if (review?.verdict !== 'APPROVE') return 'Missing independent approval.'
  if (coding.contract === 'retry' && !(review.tests?.passed === true && review.tests.cases === 144))
    return 'Protected retry checks did not pass.'
  if (coding.contract === 'project' && coding.tests.length &&
      !validTestReceipt(projectTests, input, binding, result?.candidateDigest ?? projectTests?.candidateDigest))
    return 'Sandboxed project tests failed or their completion could not be verified.'
}

export async function observe({ dir, binding, wire, input }, after = 0) {
  const { state, result } = await wire.request({ kind: 'view', binding, after })
  if (state === null) {
    check(!after && !optional(join(dir, 'accepted.json')))
    return { summary: `${binding.jobId}: launch not yet confirmed. Do not resubmit.` }
  }
  check(state?.diagnostic === !input.coding && same(binding, state, idFields) && same(input, state, facts) &&
    Number.isSafeInteger(state.revision) && state.revision <= 130 && Array.isArray(state.events) &&
    state.events.length === state.revision - after && state.events.every((event, i) => event.seq === after + i + 1) &&
    Array.isArray(state.commands) && state.commands.length <= 32)
  const { accepted, execution, guard, decision, revision } = state
  const events = state.events.map(e => `${e.seq}:${label(e.type)}`)
  const sealed = closed.has(guard) && execution !== 'stop-unconfirmed'
  const marker = join(dir, 'accepted.json'), prior = optional(marker)
  if (accepted) {
    check(same(binding, accepted, ['attempt', 'epoch', 'sessionId']) && accepted.disposition === 'started' &&
      uuid(accepted.rpcId) && state.rpcId === accepted.rpcId && accepted.at < input.deadline &&
      Number.isSafeInteger(accepted.at) && (prior || state.events.some(e => e.type === 'accepted')))
    once(marker, { envelopeDigest: binding.envelopeDigest, ...accepted })
  } else check(!prior)
  const workspace = input.workspace === true
  const idle = workspace && execution === 'idle' && !guard
  check((state.workspace === true) === workspace || (!accepted && execution === 'unknown'))
  if (idle) checkIdle(state, input)
  const active = accepted && !guard && Date.now() < input.deadline && (idle || ['running', 'waiting'].includes(execution))
  if (sealed) once(join(dir, 'quiescent.json'), { envelopeDigest: binding.envelopeDigest, guard, revision })
  const blocker = input.coding && sealed && execution === 'settled' && codingBlocker(input, binding, state, result)
  const commands = state.commands.map(c => `${label(c.kind)}:${label(c.status)}` +
    (c.kind === 'continue' && uuid(c.id) ? ` (${c.id})` : ''))
  const summary = [
    `${binding.jobId} · ${input.machineId} · attempt ${binding.attempt} · session ${binding.sessionId} · ${input.coding?.autonomous ? 'autonomous coding' : input.coding ? 'connected coding pilot' : 'loopback diagnostic only'}`,
    `${label(execution)} · revision ${revision}` + (guard ? ` · guard: ${label(guard)}` : ''),
    active ? input.coding && !input.coding.autonomous ? 'Accepted · host connection required for model calls.' : 'Accepted — safe to detach.' : '',
    input.coding?.autonomous && active && state.inference ? `VM inference: ${label(state.inference.role)}` :
      input.coding && active && state.inference ? `Waiting for ${label(state.inference.role)} · if disconnected: /instabox pickup ${binding.jobId}` : '',
    input.coding && Number.isInteger(state.failedStep) && `Native Fabric failed at stage ${state.failedStep}.`,
    input.coding?.tests?.length && execution === 'settled' && !guard && 'Awaiting isolated project tests and shutdown.',
    idle && active ? `Workspace · task ${state.turn} complete · provider idle pause 10m (estimated ${new Date(state.idleSince + idleSeconds * 1000).toISOString()}).` : '',
    idle && active ? (mayContinue(state) ? `/instabox continue ${binding.jobId} <task> · ` : 'No more tasks · ') +
      `/instabox close ${binding.jobId} to finish and package files.` : '',
    decision && active ? 'Decision pending; use /instabox decisions ' + binding.jobId : '',
    events.join(' '), commands.join(' '),
    blocker ? `${blocker} No merge review. /instabox fetch ${binding.jobId} for inspection only.` :
      sealed ? validArchive(result) ? 'Staged result available. Not verified.' : 'Candidate not yet available; evidence retained.' : '',
    `Work cutoff ${new Date(input.deadline).toISOString()} · cost unknown`,
  ].filter(Boolean).join('\n')
  return { state, result, active, idle, sealed, summary, ...(blocker && { blocker }), terminal: closed.has(guard) || guard === 'stop-unconfirmed' }
}

export async function control(ctx, action, snapshot) {
  const { dir, binding, wire, recheck } = ctx
  check(snapshot.active, 'No confirmed live attempt open for controls.')
  const { revision } = snapshot.state
  if (action.kind === 'continue') check(snapshot.idle && mayContinue(snapshot.state), 'Workspace not idle, too late or at its command limit.')
  else if (action.kind === 'close') check(snapshot.idle, 'Close requires an idle workspace. Cancel to interrupt active work.')
  else if (action.kind !== 'cancel') check(!snapshot.idle, 'Use continue for a new workspace task.')
  // One durable intent per revision, even across concurrent Pi processes. A
  // lost transport response does not authorize a new ID or a new RPC write.
  // Cancellation has its own slot even if an earlier RPC reply was lost.
  const file = join(dir, `${action.kind === 'cancel' ? 'cancel' : 'command'}-${revision}.json`)
  const prior = optional(file)
  if (prior) {
    check(prior.actionDigest === digest(JSON.stringify(action)), 'Conflicting pending command. Reconcile first.')
    return { summary: `Command ${prior.id} already recorded; use attach or reconcile for delivery status.` }
  }
  await recheck()
  check(Date.now() < ctx.input.deadline && (action.kind !== 'continue' || mayContinue(snapshot.state)), 'Command expired.')
  const id = randomUUID()
  once(file, { id, revision, actionDigest: digest(JSON.stringify(action)) })
  // An absent or mismatched acknowledgement cannot tell us whether the worker
  // already consumed the command. Keep the intent and identify it for recovery.
  try {
    const receipt = await wire.request({ kind: 'control', binding, action, revision, id })
    check(receipt?.submitted === id)
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw Error(`Command ${id}: Delivery unknown. Do not resubmit. Use /instabox reconcile ${binding.jobId}.`)
  }
  // Only a matching acknowledgement may arm a follower. An older idle
  // revision can still be visible while this command waits in the inbox.
  const follow = ['continue', 'close', 'answer'].includes(action.kind)
    ? { target: binding.jobId, command: id, after: revision, kind: action.kind } : undefined
  return { summary: `${binding.jobId}: ${action.kind} ${id} submitted, not yet observed. Attach for delivery and stop status.`,
    ...(follow && { follow }) }
}

export async function fetchReview(ctx, snapshot) {
  const { wire, dir, binding, preview } = ctx
  const { result, state, sealed } = snapshot
  check(sealed && validArchive(result), 'No sealed candidate. Reconcile for stop and packaging evidence.')
  check(result.envelopeDigest === binding.envelopeDigest && result.inputDigest === preview.input.digest &&
    result.revision === state.revision && hash(result.candidateDigest) &&
    result.partial === (state.guard !== 'exited' || state.execution !== 'settled'))
  const archive = Buffer.alloc(result.size)
  for (let offset = 0; offset < archive.length; offset += chunkSize) {
    const part = await wire.request({ kind: 'chunk', binding, offset, digest: result.digest })
    check(part.offset === offset && typeof part.data === 'string' && part.data.length <= 4 * chunkSize / 3)
    const bytes = Buffer.from(part.data, 'base64')
    check(bytes.length === Math.min(chunkSize, archive.length - offset) && digest(bytes) === part.digest)
    bytes.copy(archive, offset)
  }
  check(digest(archive) === result.digest)
  const id = randomUUID(), file = join(dir, `download-${id}.bin`), tree = join(dir, `candidate-${id}`)
  await writeFile(file, archive, { flag: 'wx', mode: 0o600, flush: true })
  await unpackInput(file, { digest: result.digest, size: result.size, inputDigest: result.candidateDigest }, tree)
  const patch = await makePatch(preview.retained, tree)
  check(patch.candidateDigest === result.candidateDigest && patch.inputDigest === preview.input.digest)
  const review = await localReview(preview, patch)
  const path = join(dir, `review-${id}.patch`)
  await writeFile(path, patch.patch, { flag: 'wx', mode: 0o600, flush: true })
  publish(join(dir, `evidence-${id}.json`), { result, state, patchDigest: patch.patchDigest, review })
  return { summary: [
    `${result.partial ? 'Partial' : 'Complete'} ${ctx.input.coding ? 'coding candidate' : 'diagnostic'} · not verified · original checkout untouched`,
    `Review: ${review.path}`, `Patch: ${path}`, `Local divergence: ${review.divergence}`,
    `Changed paths: ${JSON.stringify(review.changed)} · conflicts: ${JSON.stringify(review.conflicts)}`,
  ].join('\n') }
}
