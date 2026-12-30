import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, once } from './client.js'
import { evidence } from './coding-exchange.js'
import { projectManifest } from './coding-project.js'
import { digest } from './storage.js'
import { runId } from './remote/coding-contract.mjs'
import { original, verify } from './remote/retry.mjs'
import { decodeProject, readProject } from './remote/project.mjs'
import { validTestReceipt } from './remote/test-receipt.mjs'
import { manifestTree } from './workspace.js'

// Only for the bounded retry contract. A verifier's opinion without local
// checks is never a passing test result, particularly for arbitrary text.
export function canConfirmPilot(facts) {
  return ['sealed', 'identity', 'independent', 'approved', 'sameCandidate', 'tested', 'brokenRejected']
    .every(k => facts != null && Object.hasOwn(facts, k) && facts[k] === true)
}

// Reuse is a separate decision from importing files. Reconstruct the expected
// tree from local role receipts even when automatic retrieval was disabled.
export function approvedWarmProject(ctx, state, result) {
  try {
    const { input, binding } = ctx, { coding } = input, { review } = state
    if (coding.contract !== 'project' || coding.warm !== true || review?.verdict !== 'APPROVE' ||
        review.tests !== null || !runId(review.implementation) || !runId(review.verifier) ||
        review.implementation === review.verifier) return false
    const { source, approved } = evidence(ctx, state)
    return approved && review.digest === digest(source) &&
      digest(JSON.stringify(projectManifest(source, coding.files, ctx.preview.input.files))) === result.candidateDigest &&
      (coding.tests.length ? validTestReceipt(state.projectTests, input, binding, result.candidateDigest)
        : !Object.hasOwn(state, 'projectTests'))
  } catch { return false }
}

function sameProject({ input, preview }, tree, candidate, source) {
  const { files, tests } = input.coding
  if (readProject(tree, files) !== source) return false
  // Overlay reviewed bytes on the authenticated base. Every unselected row,
  // including its path and mode, must still match that base exactly.
  const expected = projectManifest(source, files, preview.input.files)
  if (digest(JSON.stringify(expected)) !== candidate.digest) return false
  const originals = new Map(preview.input.files.map(row => [row.path, row.sha256]))
  return decodeProject(source, files).every(({ path, text }) => !tests.includes(path) || digest(text) === originals.get(path))
}

export async function codingReview(ctx, snapshot, tree) {
  const { input, binding, dir } = ctx, { state, result } = snapshot
  const { source, approved, usage } = evidence(ctx, state, input.coding.autonomous ? readProject(tree, input.coding.files) : undefined)
  const { review } = state, { file, contract } = input.coding
  const candidate = await manifestTree(tree), [row] = candidate.files
  const actual = digest(source)
  const facts = {
    sealed: snapshot.sealed === true && state.guard === 'exited' && state.execution === 'settled' && result.partial === false,
    identity: result.envelopeDigest === binding.envelopeDigest && result.inputDigest === input.inputDigest &&
      result.revision === state.revision && state.sessionId === binding.sessionId,
    independent: runId(review?.implementation) && runId(review?.verifier) && review.implementation !== review.verifier,
    approved: approved && review?.verdict === 'APPROVE',
    sameCandidate: candidate.digest === result.candidateDigest && review?.digest === actual && (contract === 'project'
      ? sameProject(ctx, tree, candidate, source)
      : candidate.files.length === 1 && row.path === file && row.sha256 === actual &&
        row.mode === 0o100644 && readFileSync(join(tree, file), 'utf8') === source),
  }
  check(Object.values(facts).every(v => v === true), 'Missing approval or mismatched coding evidence. No integration authorized.')
  const tests = contract === 'retry' ? verify(source) : null
  if (tests) check(canConfirmPilot({ ...facts,
    tested: tests.passed && tests.cases === 144 && review.tests?.passed === true && review.tests.cases === tests.cases,
    brokenRejected: verify(original).passed === false,
  }), 'The protected retry checks failed. No integration authorized.')
  else check((contract === 'text' || contract === 'project') && review.tests === null)
  const testedProject = contract === 'project' && input.coding.tests.length > 0
  check(testedProject
    ? validTestReceipt(state.projectTests, input, binding, result.candidateDigest)
    : !Object.hasOwn(state, 'projectTests'), 'Missing or unexpected project test evidence. No integration authorized.')
  const receipt = { jobId: binding.jobId, attempt: binding.attempt, envelope: binding.envelopeDigest,
    candidate: candidate.digest, source: actual, implementation: review.implementation, verifier: review.verifier,
    verdict: review.verdict, usage, tests }
  if (testedProject) receipt.projectTests = state.projectTests
  once(join(dir, 'coding-review.json'), receipt)
  return receipt
}
