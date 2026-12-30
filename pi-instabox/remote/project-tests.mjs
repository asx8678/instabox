// Privileged supervisor. Only the immutable runner inside the second service
// executes project code. Neither its output nor its writable tree is evidence.
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readEnvelope, viewJob } from '../jobs.js'
import { digest } from '../storage.js'
import { unpackInput } from '../transfer.js'
import { manifestTree } from '../workspace.js'
import { runId, validCoding } from './coding-contract.mjs'
import { launchContained, releaseContained } from './containment.mjs'
import { decodeProject, projectManifest, projectPaths, projectReplacement, readProject, testRunner } from './project.mjs'
import { canPassProject } from './test-receipt.mjs'

function check(ok) { if (!ok) throw Error('Unbound project test evidence.') }

async function snapshot(root, files, baseFiles) {
  check(realpathSync(root) === root)
  const wire = readProject(root, files)
  const manifest = await manifestTree(root)
  // The original anchors the full archive; a staged test copy has no base.
  const expected = projectManifest(wire, files, baseFiles === null ? manifest.files : baseFiles)
  check(digest(JSON.stringify(expected)) === manifest.digest)
  return { manifest, wire }
}

function approved(dir, input, binding, wire) {
  const state = viewJob(dir, binding)
  const review = state?.review
  check(state?.execution === 'settled' && state.guard === undefined && !state.inference &&
    state.inputDigest === input.inputDigest && state.deadline === input.deadline &&
    state.accepted?.disposition === 'started' && !state.commands.some(c => c.kind === 'cancel') &&
    review?.verdict === 'APPROVE' && review.tests === null && review.digest === digest(wire) &&
    runId(review.implementation) && runId(review.verifier) && review.implementation !== review.verifier)
}

async function execute(work, testBinding, deadline) {
  const budget = deadline - Date.now()
  // Reserve launch and shutdown headroom around the 50s service cap.
  if (!Number.isSafeInteger(deadline) || budget < 60_000) return { admitted: false, drained: true, passed: false }
  const cutoff = performance.now() + budget
  const service = await launchContained({ ...testBinding, deadline, testing: true,
    runtime: '/opt/pi-instabox/runtime', work })
  const { child } = service
  let admitted = false, drained = false, passed = false, bytes = 0, exited = false
  const failure = Promise.withResolvers(), closed = Promise.withResolvers()
  const fail = () => failure.resolve(false)
  child.once('error', fail)
  child.once('exit', (code, signal) => { exited = code === 0 && signal === null })
  child.once('close', (code, signal) => closed.resolve(exited && code === 0 && signal === null))
  child.stdin.on('error', fail)
  child.stdin.end()
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('error', fail)
    stream.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 256 * 1024) { fail(); stream.destroy() }
    })
  }
  const left = () => Math.min(deadline - Date.now(), cutoff - performance.now())
  const timer = setTimeout(fail, Math.max(0, left()))
  try {
    await service.ready()
    admitted = true
    passed = await Promise.race([failure.promise, closed.promise]) && left() > 0
  } catch {
    passed = false
  } finally {
    clearTimeout(timer)
    const stopped = await service.stop()
    const quiet = await service.quiescent()
    // A failed stop or an unobserved launcher close must fence reuse even when
    // the other checks succeeded. Do not yield the reserved UID in that case.
    let timeout
    try {
      const finished = await Promise.race([closed.promise.then(() => true),
        new Promise(resolve => { timeout = setTimeout(() => resolve(false), 3000) })])
      if (!finished) child.kill('SIGKILL')
      drained = stopped === true && quiet === true && finished && await releaseContained(testBinding) === true
    } finally { clearTimeout(timeout) }
  }
  return { admitted, drained, passed }
}

// Each language must independently be able to fail a mixed run. Use only
// fixed probe sources, and require admission and UID release on every run.
export async function probeProjectTests(dir, jobId) {
  for (const [name, nodePass, pythonPass] of [
    ['pass', true], ['fail', false], ['mixed', true, true],
    ['mixed-python-fail', true, false], ['mixed-ts-fail', false, true],
  ]) {
    const work = join(dir, 'probe-' + name), repo = join(work, 'repo')
    mkdirSync(work, { mode: 0o700 })
    mkdirSync(repo, { mode: 0o700 })
    const mixed = pythonPass !== undefined
    const files = mixed ? ['probe.test.mts', 'test_probe.py'] : ['probe.test.mjs']
    writeFileSync(join(work, 'project-tests.json'), JSON.stringify({ files }), { flag: 'wx', mode: 0o600 })
    writeFileSync(join(repo, files[0]), `import test from 'node:test'
import assert from 'node:assert/strict'
test('isolated test runtime', () => {
  assert.equal(process.permission.has('fs.write'), false)
  assert.equal(process.permission.has('child'), false)
  const result${mixed ? ': boolean' : ''} = ${nodePass}
  assert.equal(result, true)
})\n`, { flag: 'wx', mode: 0o600 })
    if (mixed) writeFileSync(join(repo, files[1]), `import unittest

class Probe(unittest.TestCase):
    def test_runtime(self):
        self.assertTrue(${pythonPass ? 'True' : 'False'})
`, { flag: 'wx', mode: 0o600 })
    const result = await execute(work, { jobId, epoch: randomUUID() }, Date.now() + 70_000)
    check(result.admitted && result.drained && result.passed === (nodePass && pythonPass !== false))
  }
}

export async function runProjectTests({ dir, input, binding }) {
  const { jobId, epoch, envelopeDigest } = binding
  const staged = readEnvelope(dir, envelopeDigest)
  check(JSON.stringify(staged) === JSON.stringify(input) && digest(JSON.stringify(input)) === envelopeDigest &&
    input.jobId === jobId && input.epoch === epoch && input.approval?.approved === true &&
    input.approval.clean === true && input.coding?.contract === 'project' && validCoding(input.coding))
  const { coding } = input, { files, tests } = coding
  const selected = projectPaths(files, tests) && tests.length > 0
  check(selected)
  const original = join(dir, 'test-original'), source = join(dir, 'work/repo')
  await unpackInput(join(dir, 'input.bin'), { ...input.archive, inputDigest: input.inputDigest }, original)
  const before = await snapshot(original, files, null)
  check(before.manifest.digest === input.inputDigest && digest(before.wire) === coding.source)
  const candidate = await snapshot(source, files, before.manifest.files)
  const candidateDigest = candidate.manifest.digest
  check(projectReplacement(coding, before.wire, candidate.wire) === candidate.wire)
  approved(dir, input, binding, candidate.wire)

  const work = join(dir, 'test-work'), repo = join(work, 'repo')
  mkdirSync(work, { mode: 0o700 })
  mkdirSync(repo, { mode: 0o700 })
  // Materialize only authenticated bytes, never reopen candidate paths to copy.
  for (const { path, text } of decodeProject(candidate.wire, files)) {
    const target = join(repo, path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, Buffer.from(text), { flag: 'wx', mode: 0o600 })
  }
  const copy = await snapshot(repo, files)
  check(copy.wire === candidate.wire)
  writeFileSync(join(work, 'project-tests.json'), JSON.stringify({ files: tests }), { flag: 'wx', mode: 0o600 })

  const testBinding = { jobId, epoch: randomUUID() }
  check(testBinding.epoch !== epoch)
  const result = await execute(work, testBinding, Math.min(input.deadline, Date.now() + 70_000))
  const after = await snapshot(source, files, before.manifest.files)
  const sameTree = after.manifest.digest === candidateDigest && after.wire === candidate.wire
  approved(dir, input, binding, candidate.wire)
  return { version: 1, runner: testRunner(tests), jobId, epoch, envelopeDigest, candidateDigest, files: tests,
    admitted: result.admitted, drained: result.drained,
    passed: canPassProject({ bound: true, sameTree, selected, ...result }) }
}
