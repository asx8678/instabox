// Read-only import. No resume, control, upload, Git operation, or registration
// change. Even observe's local receipts belong to the private staging area.
import { lstatSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { check, observe, optional } from './client.js'
import { connect } from './live.js'
import { codingReview } from './coding-review.js'
import { authorize, checkpointRows, chunkSize, hash, uuid, validArchive } from './protocol.js'
import { scopeKey } from './registry.js'
import { releaseDigest } from './release.js'
import { digest } from './storage.js'
import { unpackInput, validateManifest } from './transfer.js'
import { limits } from './workspace.js'
import { materialize, missing, plain, scan } from './remote/sync-wire.mjs'

function launch(jobDir, target, repo) {
  const read = key => optional(join(jobDir, key + '.json'))
  const { entry } = read('worker'), { binding, times } = read('binding')
  const input = read('input'), preview = read('preview'), intent = read('intent'), start = read('start')
  authorize(input, binding, target)
  check(intent.jobId === target && intent.taskDigest === input.taskDigest && intent.name === preview.profile.name &&
    intent.workspace === input.workspace && start.envelopeDigest === binding.envelopeDigest &&
    input.machineId === entry.id && input.tag === entry.tag && input.workspace === entry.workspace && input.coding?.autonomous === entry.autonomous &&
    entry.role === 'worker' && entry.activeJob === target && entry.source === preview.profile.snapshotId &&
    times.deleteAt === Date.parse(entry.deleteAt) && times.workUntil === input.deadline &&
    input.profileDigest === preview.profile.profileDigest && input.imageDigest === preview.profile.imageDigest &&
    input.inputDigest === preview.input.digest && preview.repo === realpathSync(repo) &&
    preview.retained === join(jobDir, 'input'), 'Checkout or managed job receipts do not match.')
  validateManifest(preview.input.files, input.inputDigest)
  return { entry, binding, input, preview }
}

async function download(size, request, sealed = false) {
  const bytes = Buffer.alloc(size)
  for (let offset = 0; offset < size; offset += chunkSize) {
    const part = await request(offset)
    check(part.offset === offset && typeof part.data === 'string' && part.data.length <= 4 * chunkSize / 3)
    const chunk = Buffer.from(part.data, 'base64')
    check(chunk.length === Math.min(chunkSize, size - offset) && chunk.toString('base64') === part.data &&
      (!sealed || digest(chunk) === part.digest))
    chunk.copy(bytes, offset)
  }
  return bytes
}

async function sealedCandidate({ dir, wire, binding, input }, { state, result }, remote) {
  check(state.guard === 'exited' && state.execution === 'settled' && validArchive(result) && result.partial === false &&
    result.envelopeDigest === binding.envelopeDigest && result.inputDigest === input.inputDigest &&
    result.revision === state.revision && hash(result.candidateDigest), 'A complete guard-sealed result is required.')
  const bytes = await download(result.size, offset => wire.request({ kind: 'chunk', binding, offset, digest: result.digest }), true)
  check(digest(bytes) === result.digest)
  const path = join(dir, 'candidate.bin')
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
  await unpackInput(path, { size: result.size, digest: result.digest, inputDigest: result.candidateDigest }, remote)
  return { digest: result.candidateDigest, transferredBytes: result.size }
}

async function idleCandidate({ wire, binding, input, signal }, revision, manifest, remote) {
  check(input.releaseDigest === releaseDigest(), 'Workspace checkpoint needs the current protected release.')
  const first = await wire.request({ kind: 'checkpoint', binding, revision, page: 0 })
  const { snapshot, digest: sum, total } = first
  check(hash(snapshot) && hash(sum) && Number.isSafeInteger(total) && total >= 0 && total <= limits.files)
  async function ask(fields) {
    const part = await wire.request({ kind: 'checkpoint', binding, revision, snapshot, ...fields })
    check(part.revision === revision && part.digest === sum && part.snapshot === snapshot)
    return part
  }
  const files = []
  do {
    const page = files.length, part = page ? await ask({ page }) : first
    check(part.revision === revision && part.page === page && part.total === total && Array.isArray(part.files) &&
      part.files.length === Math.min(total - page, checkpointRows))
    files.push(...part.files)
  } while (files.length < total)
  const { entries } = validateManifest(files, sum)

  // Only request unknown content, once, even across renames or mode changes.
  const changed = new Set(missing(entries, manifest.files.map(f => f.sha256)))
  const indexes = []
  let transferredBytes = 0
  for (const [index, file] of entries.entries()) {
    if (!changed.has(file)) continue
    indexes.push(index)
    transferredBytes += file.size
  }
  const delta = await download(transferredBytes, offset => ask({ indexes, offset }))
  signal?.throwIfAborted()
  await materialize(remote, entries, sum, manifest, delta)
  async function verify() {
    check(JSON.stringify(await ask({ page: 0 })) === JSON.stringify(first), 'Checkpoint changed during retrieval.')
  }
  return { digest: sum, transferredBytes, verify }
}

export async function managedSource({ home, repo, scope, run, signal, target, dir, previous, observation }) {
  signal?.throwIfAborted()
  check(uuid(target) && [home, repo, dir].every(isAbsolute) && (previous === null || (isAbsolute(previous.base) && hash(previous.digest))))
  const stage = lstatSync(dir)
  check(stage.isDirectory() && stage.uid === process.geteuid() && !(stage.mode & 0o077) && !readdirSync(dir).length)
  dir = await plain(dir)
  const jobDir = join(realpathSync(home), 'jobs', scopeKey(scope), target)
  const checkout = realpathSync(repo)
  check(realpathSync(jobDir) === jobDir && [checkout, jobDir].every(p => p !== dir && !dir.startsWith(p + '/')))
  const job = launch(jobDir, target, repo)
  const { entry, binding, input, preview } = job
  const base = previous?.base ?? preview.retained, inputDigest = previous?.digest ?? input.inputDigest
  const remote = join(dir, 'remote')
  const root = await plain(base)
  check(dir !== root && !dir.startsWith(root + '/'))
  const manifest = await scan(root, inputDigest)
  const connection = await connect({ home, scope, run, signal }, target, entry, jobDir)
  check(!connection.sleeping, 'Workspace sleeping. No wake requested.')
  const ctx = { dir, signal, input, binding, ...connection }
  await ctx.recheck()
  const before = await observe(ctx)
  const { state, sealed } = before
  if (observation) check(state?.revision === observation.revision && observation.kind === (sealed ? 'sealed' : 'idle'),
    'Workspace advanced since the observed completion. No stale checkpoint staged.')
  check(state?.accepted && !state.decision && (sealed || (before.active && before.idle)),
    'Expected an idle workspace or a complete guard-sealed result.')
  for (const key of ['accepted.json', 'quiescent.json']) {
    const prior = optional(join(jobDir, key))
    if (prior) check(JSON.stringify(prior) === JSON.stringify(optional(join(dir, key))))
  }
  const result = sealed ? await sealedCandidate(ctx, before, remote) :
    await idleCandidate(ctx, state.revision, manifest, remote)
  await scan(base, inputDigest)
  check(JSON.stringify(launch(jobDir, target, repo)) === JSON.stringify(job))
  await ctx.recheck()
  await result.verify?.()
  const after = await observe(ctx)
  check(JSON.stringify(after.state) === JSON.stringify(state) && JSON.stringify(after.result) === JSON.stringify(before.result) &&
    (sealed ? after.sealed : after.active && after.idle), 'Workspace changed during retrieval.')
  signal?.throwIfAborted()
  const coding = input.coding && await codingReview({ ...job, dir: jobDir }, after, remote)
  return { base, remote, inputDigest, digest: result.digest, transferredBytes: result.transferredBytes,
    revision: state.revision, ...(coding && { coding }) }
}
