import test from 'node:test'
import assert from 'node:assert/strict'
import { digest } from '../storage.js'
import { verifyAutonomous } from '../remote/autonomous-evidence.mjs'
import { autonomousModels, roles } from '../remote/coding-contract.mjs'
import { encodeProject } from '../remote/project.mjs'
import { promptFor } from '../remote/role-prompts.mjs'

const id = n => `00000000-0000-4000-8000-00000000000${n}`
const files = ['answer.js', 'answer.test.js']
const project = (value, expected = 42) => encodeProject([
  { path: files[0], text: `export default ${value}\n` },
  { path: files[1], text: `import answer from './answer.js'; if (answer !== ${expected}) throw Error()\n` },
])
const original = project(0), candidate = project(42)
function fixture(wire = candidate, plan = 'Return the expected number.') {
  const coding = { contract: 'project', autonomous: true, warm: false, files, tests: [files[1]],
    source: digest(original), models: { ...autonomousModels } }
  const input = { task: 'Return 42.', coding }
  const state = { accepted: { disposition: 'started', rpcId: id(9) }, rpcId: id(9), revision: 12, events: [],
    guard: 'exited', execution: 'settled', remotePlan: plan, commands: [], autonomousReceipts: [],
    review: { tests: null, verdict: 'APPROVE', digest: digest(wire), implementation: 'worker-01', verifier: 'worker-02' } }
  const replies = {}, answers = [plan, wire, 'APPROVE']
  for (const [i, role] of roles.entries()) {
    const decisionId = id(i + 4), textDigest = digest(answers[i])
    state.commands.push({ kind: 'model', status: 'delivered', id: id(i + 1), expectedRevision: 4 * i + 1, role, decisionId, textDigest })
    state.events.push({ seq: 4 * i + 1, type: 'request-' + role })
    for (const action of ['intent', 'dispatching', 'delivered'])
      state.events.push({ seq: state.events.length + 1, type: 'command-' + action, commandId: id(i + 1) })
    state.autonomousReceipts.push({ role, model: coding.models[role], decisionId, textDigest,
      promptDigest: digest(promptFor(role, input, original, replies, false)), usage: { input: i + 10, output: i + 1, cost: null } })
    replies[role] = answers[i]
  }
  return { input, state, wire }
}
const replay = ({ input, state, wire }) => verifyAutonomous(input, state, original, wire)
const deny = (data, message) => assert.throws(() => replay(data),
  error => error.message === 'Invalid autonomous evidence.' && !error.cause, message)

test('replays the canonical full project and reports only approved usage', () => {
  const data = fixture(), before = structuredClone(data)
  assert.deepEqual(replay(data), { source: candidate, approved: true,
    usage: roles.map((role, i) => ({ role, model: autonomousModels[role], input: i + 10, output: i + 1, cost: null })) })
  assert.deepEqual(data, before)
})

test('even matching receipts cannot approve changed tests, deltas, malformed or unchanged projects or questions', () => {
  for (const wire of [project(42, 0), original, candidate + ' ', JSON.stringify(JSON.parse(candidate).slice(0, 1)), 'private invalid JSON']) {
    deny(fixture(wire))
  }
  for (const plan of ['QUESTION: which?', ' ', 'x'.repeat(2049)]) deny(fixture(candidate, plan))
})

test('rejects unsettled, ambiguous, reordered and altered evidence', () => {
  const mutations = [
    s => { delete s.accepted }, s => { s.accepted.disposition = 'failed' }, s => { s.rpcId = id(8) },
    s => { s.execution = 'running' }, s => { s.guard = 'running' }, s => { s.inference = {} },
    s => { s.review.tests = {} }, s => { s.review.verdict = 'REJECT' }, s => { s.review.digest = digest(original) },
    s => { s.review.verifier = s.review.implementation }, s => { s.remotePlan += ' changed' },
    s => { s.events[1].commandId = id(8) }, s => { s.events[3].type = 'command-rejected' },
    s => { s.commands[1].expectedRevision++ }, s => { s.events.pop() },
    s => s.commands.pop(), s => s.commands.reverse(), s => s.autonomousReceipts.reverse(),
    s => s.autonomousReceipts.push(s.autonomousReceipts[2]), s => { s.commands[1].expectedRevision = 1 },
    s => { s.commands[0].expectedRevision = 0 }, s => { s.commands[2].status = 'dispatching' },
    s => { s.commands[0].kind = 'steer' }, s => { s.commands[0].id = 'invalid' },
    s => { s.commands[2].id = s.commands[0].decisionId }, s => { s.commands[0].role = 'verifier' },
    s => { s.commands[1].decisionId = s.autonomousReceipts[1].decisionId = s.commands[0].decisionId },
    s => { s.autonomousReceipts[0].decisionId = id(7) }, s => { s.autonomousReceipts[0].prompt = 'extra' },
    s => { s.autonomousReceipts[2].model = autonomousModels.main }, s => { s.autonomousReceipts[1].usage.cost = 0 },
    s => { s.autonomousReceipts[0].usage.input = 0 }, s => { s.autonomousReceipts[0].usage.output = 1.5 },
    s => { s.autonomousReceipts[1].usage.extra = true },
    s => { s.remotePlan = 'New plan'; s.commands[0].textDigest = s.autonomousReceipts[0].textDigest = digest(s.remotePlan) },
    (_, i) => { i.task += ' changed' }, (_, i) => { i.coding.source = digest(candidate) },
    (_, i) => { delete i.coding.autonomous }, (_, i) => { i.coding.warm = true },
    (s, i) => { s.autonomousReceipts[2].model = i.coding.models.verifier = autonomousModels.main },
  ]
  for (const i of roles.keys()) {
    mutations.push(s => { s.autonomousReceipts[i].promptDigest = digest('wrong') },
      s => { s.commands[i].textDigest = s.autonomousReceipts[i].textDigest = digest('wrong') },
      s => { s.commands[i].textDigest = digest('wrong') })
  }
  for (const change of mutations) {
    const data = fixture()
    change(data.state, data.input)
    deny(data, String(change))
  }
})
