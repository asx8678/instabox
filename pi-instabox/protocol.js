// A connected coding job carries public, allowlisted model identifiers, never
// credentials, endpoints, executable programs or arbitrary runner settings.
import { validCoding } from './remote/coding-contract.mjs'
import { decodeProject, projectLimits, projectManifest, readProject } from './remote/project.mjs'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isTaskText, readEnvelope, submit, viewJob } from './jobs.js'
import { digest, publish } from './storage.js'
import { manifestTree } from './workspace.js'
import { packInput, unpackInput } from './transfer.js'

export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
export const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
// The separate metadata upload includes up to 128 paths, 12 repeated test
// paths and an escaped task. Each individual RPC remains capped at 128 KiB.
export const maxEnvelope = 256 * 1024
export const chunkSize = 192 * 1024
export const checkpointRows = 128 // even 1024-byte quoted names fit one transport response
export const maxArchive = 40 * 1024 * 1024
export const idFields = ['version', 'jobId', 'epoch', 'attempt', 'sessionId', 'envelopeDigest']
export const facts = ['machineId', 'tag', 'inputDigest', 'profileDigest', 'imageDigest', 'deadline', 'taskDigest']
export const same = (a, b, keys) => keys.every(k => a?.[k] != null && a[k] === b?.[k])
export const validArchive = file => hash(file?.digest) && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= maxArchive
const requireThat = ok => { if (!ok) throw Error('Invalid managed job identity, payload or deadline.') }
const read = path => JSON.parse(readFileSync(path, 'utf8'))

export function envelope({ jobId, task, machineId, tag, profileDigest, imageDigest, inputDigest, releaseDigest, archive, deadline, workspace = false, coding }) {
  requireThat(typeof workspace === 'boolean' && (coding === undefined || (!workspace && validCoding(coding))))
  const key = { version: 1, jobId, epoch: randomUUID(), attempt: 1, sessionId: randomUUID() }
  const lease = randomUUID()
  const input = {
    ...key, mode: 'managed', ...(workspace && { workspace: true }), ...(coding && { coding }), task, taskDigest: digest(task), leaseDigest: digest(lease),
    machineId, tag, profileDigest, imageDigest, inputDigest, releaseDigest, archive, deadline,
    approval: { jobId, epoch: key.epoch, imageDigest, approved: true, clean: true },
  }
  return { input, binding: { ...key, envelopeDigest: digest(JSON.stringify(input)), lease } }
}

// Read a fixed, bounded regular file once. The root process must not be tricked
// into following an upload link, opening a device or loading any source from it.
function upload(path, size, expected) {
  requireThat(realpathSync(path) === path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    requireThat(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= size)
    const bytes = Buffer.alloc(st.size)
    for (let n = 0; n < st.size;) {
      const count = readSync(fd, bytes, n, st.size - n)
      requireThat(count > 0)
      n += count
    }
    requireThat(digest(bytes) === expected)
    return bytes
  } finally { closeSync(fd) }
}

export function authorize(input, binding, jobId) {
  requireThat((input.coding === undefined || (input.workspace === undefined && validCoding(input.coding))) &&
    (input.workspace === undefined || input.workspace === true) &&
    input.mode === 'managed' && input.version === 1 && input.attempt === 1 && input.jobId === jobId &&
    [jobId, input.epoch, input.sessionId, binding?.lease].every(uuid) && digest(binding.lease) === input.leaseDigest &&
    same(input, binding, idFields.slice(0, -1)) && digest(JSON.stringify(input)) === binding.envelopeDigest &&
    Object.keys(binding).length === idFields.length + 1)
}

export async function stage(dir, uploads, jobId, binding, releaseDigest) {
  const input = JSON.parse(upload(join(uploads, 'input.json'), maxEnvelope, binding?.envelopeDigest))
  authorize(input, binding, jobId)
  requireThat(input.releaseDigest === releaseDigest && isTaskText(input.task) && digest(input.task) === input.taskDigest &&
    [input.inputDigest, input.imageDigest, input.profileDigest, releaseDigest].every(hash) &&
    /^m_[a-zA-Z0-9_-]{1,120}$/.test(input.machineId) && /^[a-f0-9]{16}$/.test(input.tag) &&
    input.approval?.approved === true && input.approval.clean === true && same(input, input.approval, ['jobId', 'epoch', 'imageDigest']) &&
    validArchive(input.archive) && Number.isSafeInteger(input.deadline) && input.deadline > Date.now() &&
    input.deadline <= Date.now() + 76 * 60_000)
  const bytes = upload(join(uploads, 'input.bin'), input.archive.size, input.archive.digest)
  mkdirSync(dir, { mode: 0o700 }) // a partial stage is never reused or overwritten
  mkdirSync(join(dir, 'inbox'), { mode: 0o700 })
  mkdirSync(join(dir, 'work'), { mode: 0o700 })
  const file = join(dir, 'input.bin')
  writeFileSync(file, bytes, { mode: 0o600, flag: 'wx', flush: true })
  await unpackInput(file, { ...input.archive, inputDigest: input.inputDigest }, join(dir, 'work/repo'))
  if (input.coding) {
    const root = join(dir, 'work/repo')
    const { files } = await manifestTree(root)
    const { coding } = input
    if (coding.contract === 'project') {
      const wire = readProject(root, coding.files)
      requireThat(digest(wire) === coding.source &&
        digest(JSON.stringify(projectManifest(wire, coding.files, files))) === input.inputDigest)
      publish(join(dir, 'approved-files.json'), files)
    } else {
      requireThat(files.length === 1 && files[0].path === coding.file && files[0].size <= 12 * 1024 &&
        files[0].sha256 === coding.source && files[0].mode === 0o100644)
    }
  }
  publish(join(dir, 'input.json'), input)
  publish(join(dir, 'staged.json'), { staged: binding.envelopeDigest })
  return { staged: binding.envelopeDigest }
}

// One connected implementer turn per job. Two immutable slots outside the
// controller inbox: even a lease holder cannot allocate by changing IDs.
function largeControl(dir, input, body) {
  const { kind, binding, revision, id, payload, index, data } = body
  const { decisionId, size, digest: expected } = payload ?? {}
  const coding = input.coding
  requireThat(coding?.contract === 'project' && !coding.autonomous && uuid(id) && uuid(decisionId) && id !== decisionId &&
    Number.isSafeInteger(revision) && revision > 0 && hash(expected) && Number.isSafeInteger(size) &&
    size > 0 && size <= projectLimits.bundleBytes && Object.keys(payload).length === 3 &&
    Object.keys(body).length === (kind === 'control' ? 5 : 7))
  const state = viewJob(dir, binding)
  requireThat(state && !state.guard && state.execution === 'running' && state.accepted && state.diagnostic === false &&
    Date.now() < input.deadline && state.revision === revision && state.inference?.role === 'implementer' &&
    state.inference.id === decisionId && state.inference.model === coding.models.implementer && state.inference.digest === coding.source)
  const claim = digest(JSON.stringify([binding.envelopeDigest, revision, id, decisionId, size, expected]))
  const slot = i => join(dir, 'implementation-' + i + '.json')
  const load = i => {
    const part = read(slot(i))
    requireThat(part.claim === claim && part.index === i)
    return Buffer.from(part.data, 'base64')
  }
  if (kind === 'control-part') {
    requireThat((index === 0 || index === 1) && typeof data === 'string')
    const bytes = Buffer.from(data, 'base64')
    requireThat(bytes.length === (index ? Math.floor(size / 2) : Math.ceil(size / 2)) && bytes.toString('base64') === data)
    if (index) load(0)
    try { publish(slot(index), { claim, index, data }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
      requireThat(load(index).equals(bytes))
    }
    return { index, digest: digest(bytes) }
  }
  const bytes = Buffer.concat([load(0), load(1)])
  requireThat(bytes.length === size && digest(bytes) === expected)
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  decodeProject(text, coding.files)
  const action = { kind: 'model', decisionId, text }
  requireThat(expected !== coding.source && Buffer.byteLength(JSON.stringify({ kind, binding, revision, id, action })) > 128 * 1024)
  return { submitted: submit(dir, binding, revision, action, id) }
}

export function request(dir, jobId, body) {
  const { kind, binding, after, id, revision, action, offset } = body
  requireThat(Buffer.byteLength(JSON.stringify(body)) <= 128 * 1024)
  const input = read(join(dir, 'input.json'))
  authorize(input, binding, jobId)
  if (kind === 'control-part' || (kind === 'control' && Object.hasOwn(body, 'payload'))) return largeControl(dir, input, body)
  if (kind === 'control') return { submitted: submit(dir, binding, revision, action, id) }
  const state = viewJob(dir, binding, after ?? 0)
  let result
  if (state?.guard) {
    try { result = read(join(dir, 'result.json')) } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
  if (kind === 'view') return { state, result }
  requireThat(kind === 'chunk' && validArchive(result) && body.digest === result.digest &&
    Number.isSafeInteger(offset) && offset >= 0 && offset < result.size && offset % chunkSize === 0)
  const bytes = Buffer.alloc(Math.min(result.size - offset, chunkSize))
  const fd = openSync(join(dir, 'candidate.bin'), 'r')
  try { requireThat(readSync(fd, bytes, 0, bytes.length, offset) === bytes.length) }
  finally { closeSync(fd) }
  return { offset, data: bytes.toString('base64'), digest: digest(bytes) }
}

// No Git process or repository interpreter runs privileged in the VM. Seal a
// plain candidate only after the independent guard confirmed a drained scope.
export async function packageResult(dir) {
  const guard = read(join(dir, 'guard.json'))
  const { binding } = guard
  const state = viewJob(dir, binding)
  requireThat(['exited', 'expired', 'interrupted'].includes(state.guard))
  const source = join(dir, 'work/repo')
  requireThat(realpathSync(source) === source)
  const candidate = await manifestTree(source)
  const input = readEnvelope(dir, binding.envelopeDigest)
  if (state.execution === 'settled' && input.coding?.contract === 'project') {
    // Even without --test the worker cannot seal an edit to an unselected
    // path, an added file or a different locked test. The Mac repeats this
    // comparison independently against its own retained input.
    const base = read(join(dir, 'approved-files.json')), { files, tests } = input.coding
    requireThat(digest(JSON.stringify(base)) === input.inputDigest)
    const wire = readProject(source, files), expected = projectManifest(wire, files, base)
    requireThat(state.review?.digest === digest(wire) && digest(JSON.stringify(expected)) === candidate.digest &&
      expected.every((row, index) => !tests.includes(row.path) || row.sha256 === base[index].sha256))
  }
  const file = await packInput(source, candidate, join(dir, 'candidate.bin'))
  publish(join(dir, 'result.json'), {
    ...file, envelopeDigest: binding.envelopeDigest, inputDigest: state.inputDigest,
    candidateDigest: candidate.digest, revision: state.revision,
    partial: state.guard !== 'exited' || state.execution !== 'settled',
  })
}
