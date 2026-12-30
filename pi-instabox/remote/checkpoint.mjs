// Live work is writable by the confined workload. Unlike a guard-sealed
// candidate it cannot be walked by repeatedly resolving full host paths.
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { readEnvelope, viewJob } from '../jobs.js'
import { authorize, checkpointRows, chunkSize, facts, hash, same, uuid } from '../protocol.js'
import { digest } from '../storage.js'
import { validateManifest } from '../transfer.js'
import { checkWorkspaceBytes, checkWorkspacePath, limits } from '../workspace.js'

const check = ok => { if (!ok) throw Error('Invalid or changed workspace checkpoint.') }
const stamp = s => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':')
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })

// The protected entry requires Linux. Pin each ancestor while resolving
// its immediate children only. Non-Linux is for private offline fixtures.
function walk(dir, read) {
  const rows = [], stamps = new Map(), names = new Set()
  let total = 0, count = 0
  function visit(file, path, root = false) {
    const before = lstatSync(file, { bigint: true }), folder = before.isDirectory()
    check(folder || (!root && before.isFile() && before.nlink === 1n && !(before.mode & 0o7000n)))
    const fd = openSync(file, flags | (folder ? constants.O_DIRECTORY : 0))
    try {
      const mark = stamp(before)
      check(stamp(fstatSync(fd, { bigint: true })) === mark)
      stamps.set(path ?? '/', mark)
      if (folder) {
        const parent = process.platform === 'linux' ? `/proc/self/fd/${fd}` : file
        if (path === null) visit(join(parent, 'repo'), '', true)
        else {
          const stream = opendirSync(parent, { encoding: 'buffer' })
          try {
            for (let item; (item = stream.readSync());) {
              const name = utf8.decode(item.name), child = (path ? path + '/' : '') + name.normalize()
              checkWorkspacePath(child)
              const key = child.toUpperCase().toLowerCase().normalize()
              check(names.size < 8 * limits.files && !names.has(key))
              names.add(key)
              visit(join(parent, name), child)
            }
          } finally { stream.closeSync() }
        }
      } else {
        const size = Number(before.size), mode = before.mode & 0o100n ? 0o100755 : 0o100644
        check(++count <= limits.files && (total += size) <= limits.bytes)
        if (read) {
          const bytes = Buffer.alloc(size)
          for (let n = 0; n < size;) {
            const nread = readSync(fd, bytes, n, size - n)
            check(nread > 0)
            n += nread
          }
          checkWorkspaceBytes(bytes)
          rows.push({ file: { path, mode, size, sha256: digest(bytes) }, bytes })
        }
      }
      check(stamp(fstatSync(fd, { bigint: true })) === mark && stamp(lstatSync(file, { bigint: true })) === mark)
    } finally { closeSync(fd) }
  }
  visit(join(dir, 'work'), null, true)
  return { rows, stamps }
}

// A stateless checkpoint: every response is anchored to one journal revision
// and one generation of the entire tree, including the directory inodes.
export function checkpoint(dir, jobId, body, releaseDigest, liveOwner) {
  const { binding, revision, snapshot, page, indexes, offset } = body
  const input = readEnvelope(dir, binding?.envelopeDigest)
  authorize(input, binding, jobId)
  check(input.workspace === true && hash(releaseDigest) && input.releaseDigest === releaseDigest &&
    JSON.parse(readFileSync(join(dir, 'staged.json'))).staged === binding.envelopeDigest)
  const data = indexes !== undefined
  const fields = ['kind', 'binding', 'revision', ...(data ? ['indexes', 'offset'] : ['page'])]
  if (snapshot !== undefined) fields.push('snapshot')
  check(body.kind === 'checkpoint' && Object.keys(body).length === fields.length && fields.every(k => Object.hasOwn(body, k)) &&
    Number.isSafeInteger(revision) && revision > 0 && (hash(snapshot) || (snapshot === undefined && page === 0)))
  if (data) check(Array.isArray(indexes) && indexes.length > 0 && indexes.length <= limits.files &&
    Number.isSafeInteger(offset) && offset >= 0 && offset < limits.bytes && offset % chunkSize === 0)
  else check(Number.isSafeInteger(page) && page >= 0 && page < limits.files && page % checkpointRows === 0)

  function idle() {
    const s = viewJob(dir, binding)
    check(s?.diagnostic === true && same(s, input, facts) && s.workspace === true && s.guard === undefined &&
      s.execution === 'idle' && s.revision === revision && s.decision == null && s.accepted?.disposition === 'started' &&
      same(s, s.accepted, ['epoch', 'attempt', 'sessionId', 'rpcId']) && uuid(s.rpcId) &&
      Number.isSafeInteger(s.accepted.at) && Number.isSafeInteger(s.turn) && s.turn > 0 &&
      Number.isSafeInteger(s.idleSince) && s.idleSince >= s.accepted.at && s.idleSince < input.deadline &&
      Date.now() < input.deadline)
    return s.pid
  }
  const pid = idle()
  check(liveOwner(dir, pid))
  const { rows, stamps } = walk(dir, true)
  rows.sort((a, b) => Buffer.compare(Buffer.from(a.file.path), Buffer.from(b.file.path)))
  const files = rows.map(row => row.file), sum = digest(JSON.stringify(files))
  validateManifest(files, sum)
  const generation = digest(JSON.stringify([sum, [...stamps].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]))
  check(snapshot === undefined || snapshot === generation)
  const response = { revision, snapshot: generation, digest: sum }
  if (data) {
    let last = -1, size = 0
    const parts = []
    for (const i of indexes) {
      check(Number.isSafeInteger(i) && i > last && i < rows.length)
      last = i
      const { bytes } = rows[i]
      if (size < offset + chunkSize && size + bytes.length > offset)
        parts.push(bytes.subarray(Math.max(0, offset - size), offset + chunkSize - size))
      size += bytes.length
    }
    check(offset < size)
    response.offset = offset
    response.data = Buffer.concat(parts).toString('base64')
  } else {
    check(!page || page < files.length)
    response.page = page
    response.total = files.length
    response.files = files.slice(page, page + checkpointRows)
  }
  const after = walk(dir, false).stamps
  check(after.size === stamps.size && [...stamps].every(([path, mark]) => after.get(path) === mark))
  check(liveOwner(dir, pid) && idle() === pid)
  return response
}
