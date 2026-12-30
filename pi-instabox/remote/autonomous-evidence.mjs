import { isDeepStrictEqual } from 'node:util'
import { digest } from '../storage.js'
import { autonomousModels, roles, runId, validCoding, validResponse } from './coding-contract.mjs'
import { projectReplacement } from './project.mjs'
import { promptFor } from './role-prompts.mjs'

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
function check(ok) { if (!ok) throw Error() }

// Caller authenticates the snapshot, acceptance record and retained workspace.
// Rebuild each prompt from its approved predecessors, never a recorded prompt.
export function verifyAutonomous(input, state, originalWire, candidateWire) {
  try {
    const { coding } = input
    const { accepted, commands, autonomousReceipts, remotePlan, review } = state
    check(validCoding(coding) && coding.autonomous === true && coding.contract === 'project' &&
      isDeepStrictEqual(coding.models, autonomousModels) && digest(originalWire) === coding.source)
    check(accepted.disposition === 'started' && uuid(state.rpcId) && accepted.rpcId === state.rpcId &&
      state.execution === 'settled' && state.guard === 'exited' && !state.inference)
    check(Array.isArray(commands) && commands.length === roles.length &&
      Array.isArray(autonomousReceipts) && autonomousReceipts.length === roles.length)
    check(validResponse('main', remotePlan, 'project') && remotePlan === remotePlan.trim() && !/^QUESTION:/i.test(remotePlan))
    check(projectReplacement(coding, originalWire, candidateWire) === candidateWire)
    check(review.tests === null && review.verdict === 'APPROVE' && review.digest === digest(candidateWire) &&
      runId(review.implementation) && runId(review.verifier) && review.implementation !== review.verifier)

    const { events } = state
    check(Array.isArray(events) && events.length === state.revision && events.every((e, i) => e.seq === i + 1))
    const ids = new Set(), replies = {}, usage = []
    const answers = { main: remotePlan, implementer: candidateWire, verifier: 'APPROVE' }
    let previous = 0
    for (const [index, role] of roles.entries()) {
      const { id, expectedRevision, decisionId } = commands[index]
      for (const nonce of [id, decisionId]) {
        check(uuid(nonce) && !ids.has(nonce))
        ids.add(nonce)
      }
      check(Number.isSafeInteger(expectedRevision) && expectedRevision > previous &&
        (state.revision === undefined || (Number.isSafeInteger(state.revision) && expectedRevision < state.revision)))
      check(events[expectedRevision - 1]?.type === 'request-' + role)
      const trace = events.filter(e => e.commandId === id)
      check(trace.length === 3 && trace[0].seq === expectedRevision + 1 &&
        trace.map(e => e.type).join() === 'command-intent,command-dispatching,command-delivered')
      previous = expectedRevision
      const textDigest = digest(answers[role])
      check(isDeepStrictEqual(commands[index], { kind: 'model', status: 'delivered', id, expectedRevision, role, decisionId, textDigest }))
      const model = autonomousModels[role]
      const promptDigest = digest(promptFor(role, input, originalWire, replies, false))
      const receipt = autonomousReceipts[index]
      const { input: tokens, output } = receipt.usage
      check(Number.isSafeInteger(tokens) && tokens > 0 && Number.isSafeInteger(output) && output > 0 &&
        output <= 32768 && Number.isSafeInteger(tokens + output))
      const counts = { input: tokens, output, cost: null }
      check(isDeepStrictEqual(receipt, { role, model, decisionId, promptDigest, textDigest, usage: counts }))
      usage.push({ role, model, ...counts })
      replies[role] = answers[role]
    }
    return { source: candidateWire, approved: true, usage }
  } catch {
    throw Error('Invalid autonomous evidence.')
  }
}
