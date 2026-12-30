import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { answerRole } from '../../coding-exchange.js'
import { envelope } from '../../protocol.js'
import { roles } from '../../remote/coding-contract.mjs'
import { digest, publish } from '../../storage.js'

// Simulate only the VM journal and provider text. The actual exchange code
// must claim, send and replay each role identically for every coding contract.
export function exchange({ dir, preview, task, coding, poison, usage }) {
  const { profile } = preview, { models } = coding
  const { input, binding } = envelope({ jobId: randomUUID(), task, machineId: 'm_test', tag: 'a'.repeat(16),
    imageDigest: digest('image'), releaseDigest: digest('release'), inputDigest: preview.input.digest,
    profileDigest: profile.profileDigest, deadline: Date.now() + 60_000, coding })
  const { attempt, epoch, sessionId } = input
  const rpcId = randomUUID()
  const state = { ...input, task: poison, prompt: poison, diagnostic: false, envelopeDigest: binding.envelopeDigest, rpcId,
    accepted: { attempt, epoch, sessionId, rpcId, disposition: 'started', at: Date.now() },
    execution: 'running', revision: 1, events: [{ type: 'accepted', seq: 1 }], commands: [] }
  publish(join(dir, 'accepted.json'), { envelopeDigest: binding.envelopeDigest, ...state.accepted })
  const requests = [], calls = []
  const ctx = { dir, preview, input, binding, async recheck() {}, wire: { async request(message) {
    if (message.kind === 'view') return { state: structuredClone({ ...state, events: state.events.slice(message.after) }) }
    assert.equal(message.kind, 'control')
    requests.push(message)
    return { submitted: message.id }
  } } }
  function advance() {
    if (requests.length) {
      const { id, revision, action } = requests.at(-1)
      state.commands.push({ kind: action.kind, status: 'delivered', role: state.inference.role, id,
        expectedRevision: revision, decisionId: action.decisionId, textDigest: digest(action.text) })
    }
    state.events.push({ type: 'update', seq: ++state.revision })
    const role = roles[requests.length]
    state.inference = role && { role, id: randomUUID(), model: models[role], digest: coding.source,
      ...(role === 'verifier' && { implementation: 'fabric-child-id', digest: digest(requests[1].action.text) }) }
  }
  advance()
  async function send(text, adjust = () => {}, signal, clarify) {
    const snapshot = { active: true, state: structuredClone(state) }
    return answerRole(ctx, snapshot, { signal, clarify, async infer(model, prompt, { signal }) {
      signal.throwIfAborted()
      calls.push({ model, prompt })
      const response = { model, text, usage: { ...usage } }
      await adjust(response)
      return response
    } })
  }
  return { ctx, state, calls, requests, advance, send }
}
