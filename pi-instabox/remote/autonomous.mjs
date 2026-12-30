// Runs in the protected, one-shot job controller, outside both offline
// workloads. Only the fixed provider client can see the proxy placeholder.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { digest } from '../storage.js'
import { checkWorkspaceBytes } from '../workspace.js'
import { roles, validCoding, validResponse } from './coding-contract.mjs'
import { decodeProject, projectReplacement, readProject } from './project.mjs'
import { promptFor } from './role-prompts.mjs'
import { deepseek } from './deepseek.mjs'

function requireThat(value) { if (!value) throw Error('Unconfirmed autonomous inference.') }

export function canInferOffline(facts) {
  return ['approved', 'dedicated', 'accepted', 'running', 'bound', 'unclaimed', 'withinDeadline']
    .every(key => facts?.[key] === true)
}

// Construct *before* launching the untrusted workload. Never reread a file
// supplied by a running child to construct a prompt or choose a model.
export function autonomousController(dir, input, state, record, infer = deepseek) {
  const { coding, approval } = input
  requireThat(validCoding(coding) && coding.autonomous === true && input.mode === 'managed' &&
    !input.workspace && !coding.warm && approval.jobId === input.jobId && approval.epoch === input.epoch &&
    approval.imageDigest === input.imageDigest && digest(input.task) === input.taskDigest)
  const source = readProject(join(dir, 'work/repo'), coding.files)
  requireThat(digest(source) === coding.source && !state.commands.length && !state.autonomousReceipts)
  const controller = new AbortController(), replies = {}, receipts = []
  let pending
  const active = () => !controller.signal.aborted && Date.now() < input.deadline
  function claim(request) {
    const role = roles[receipts.length], model = coding.models[role]
    requireThat(canInferOffline({
      approved: approval.approved === true && approval.clean === true,
      dedicated: coding.autonomous === true && coding.warm === false,
      accepted: state.accepted?.disposition === 'started' && state.accepted.rpcId === state.rpcId,
      running: state.execution === 'running' && !state.guard && !state.review,
      bound: !!role && request.role === role && request.model === model && request.digest === digest(replies.implementer ?? source),
      unclaimed: state.commands.length === receipts.length && !receipts.some(r => r.decisionId === request.id),
      withinDeadline: active(),
    }))
    const prompt = promptFor(role, input, source, replies, false)
    const receipt = { id: randomUUID(), kind: 'model', expectedRevision: state.revision, role, decisionId: request.id }
    state.commands.push(receipt)
    function update(status, changes) {
      receipt.status = status
      record('command-' + status, changes, { commandId: receipt.id })
    }
    update('intent') // durable before billing; never reconstruct or retry an incomplete call
    const call = { receipt, update, request, promptDigest: digest(prompt) }
    pending = call
    Promise.resolve(infer({ model, prompt, signal: controller.signal })).then(
      result => { call.result = result; call.done = true },
      () => { call.done = true },
    )
  }
  // The supervisor polls this alongside its existing cancel inbox. No pending
  // callback can write the journal or send to Pi after cancellation or exit.
  function next() {
    if (!state.inference || !active()) return
    if (!pending) return claim(state.inference)
    if (!pending.done) return
    const { receipt, update, request, result, promptDigest } = pending
    const { role, model, id: decisionId } = request
    requireThat(request === state.inference && result?.model === model && !state.guard &&
      state.execution === 'running' && state.commands.at(-1) === receipt && receipt.status === 'intent')
    const { input: tokens, output, cost } = result.usage
    requireThat([tokens, output].every(n => Number.isSafeInteger(n) && n > 0) && cost === null)
    let text = result.text.trim()
    requireThat(validResponse(role, text, 'project'))
    if (role === 'implementer') {
      text = projectReplacement(coding, source, text)
      for (const row of decodeProject(text, coding.files)) checkWorkspaceBytes(Buffer.from(row.text))
    } else if (role === 'main') {
      requireThat(!/^QUESTION:/i.test(text))
      state.remotePlan = text
    }
    replies[role] = text
    receipts.push({ role, model, decisionId, promptDigest, textDigest: digest(text), usage: { input: tokens, output, cost } })
    state.autonomousReceipts = receipts
    pending = undefined
    // codingControl.answer performs the same role/nonce/digest checks as for
    // an operator reply, and durably switches to dispatching before delivery.
    return { receipt, update, command: { kind: 'model', decisionId, text } }
  }
  return { next, stop: () => controller.abort() }
}
