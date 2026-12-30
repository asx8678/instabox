// Private, quiescent staging roots only (no concurrent untrusted writers).
// PIB1 | u32 table length | table | concatenated file contents, all big-endian.
// Row: u16 path length | u16 Git mode | u32 size | 32 digest bytes | UTF-8 path.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { digest } from './storage.js'
import { checkWorkspacePath, limits, manifestTree } from './workspace.js'

const magic = Buffer.from('PIB1')
const maxTable = limits.files * (40 + 1024)
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const hash = h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h)
const fold = path => path.toUpperCase().toLowerCase().normalize()
const check = ok => { if (!ok) throw Error('Invalid or changed workspace archive.') }
const shape = (obj, keys) => obj && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k))

export { validate as validateManifest }

// Rebuild the exact workspace.js manifest, not a caller-controlled JSON encoding.
function validate(files, inputDigest) {
  check(hash(inputDigest) && Array.isArray(files) && files.length <= limits.files)
  const paths = new Map(), entries = []
  let total = 0, nodes = 0, previous = Buffer.alloc(0)
  for (const file of files) {
    check(shape(file, ['path', 'mode', 'size', 'sha256']))
    const { path, mode, size, sha256 } = file
    checkWorkspacePath(path)
    const name = Buffer.from(path)
    check(path === path.normalize() && Buffer.compare(previous, name) < 0)
    previous = name
    let dir = paths
    const parts = path.split('/')
    for (const [i, part] of parts.entries()) {
      const key = fold(part), folder = i < parts.length - 1
      if (!dir.has(key)) {
        // Bound implicit directories too: deep empty entries can exhaust inodes.
        check(++nodes <= 8 * limits.files)
        dir.set(key, { part, children: folder ? new Map() : null })
      } else check(folder && dir.get(key).children && dir.get(key).part === part)
      dir = dir.get(key).children
    }
    check((mode === 0o100644 || mode === 0o100755) && hash(sha256))
    check(Number.isSafeInteger(size) && size >= 0 && (total += size) <= limits.bytes)
    entries.push({ path, mode, size, sha256 })
  }
  check(digest(JSON.stringify(entries)) === inputDigest)
  return { entries, total }
}

function header(entries) {
  const size = entries.reduce((n, f) => n + 40 + Buffer.byteLength(f.path), 0)
  const bytes = Buffer.alloc(8 + size)
  magic.copy(bytes)
  let i = bytes.writeUInt32BE(size, 4)
  for (const { path, mode, size, sha256 } of entries) {
    i = bytes.writeUInt16BE(Buffer.byteLength(path), i)
    i = bytes.writeUInt16BE(mode, i)
    i = bytes.writeUInt32BE(size, i)
    i += bytes.write(sha256, i, 'hex')
    i += bytes.write(path, i)
  }
  return bytes
}

const stat = path => fs.lstat(path, { bigint: true })
const same = (a, b) => b && a.dev === b.dev && a.ino === b.ino
const stamp = s => [s.dev, s.ino, s.mode, s.nlink, s.size, s.ctimeNs, s.mtimeNs].join(':')

async function plain(path) {
  const real = await fs.realpath(path)
  // Account for the standard macOS temporary directory aliases only.
  if (process.platform === 'darwin') check(real.normalize() === path.replace(/^\/(var|tmp)(?=\/|$)/, '/private/$1').normalize())
  else check(real === path)
  return real
}

async function directory(path) {
  const real = await plain(path)
  check((await stat(real)).isDirectory())
  return real
}

async function target(path) {
  path = resolve(path)
  return join(await directory(dirname(path)), basename(path))
}

async function regular(path, size, mode, read) {
  const before = await stat(path)
  check(before.isFile() && before.nlink === 1n && !(before.mode & 0o7000n) && before.size === BigInt(size))
  if (mode) check(mode === (before.mode & 0o100n ? 0o100755 : 0o100644))
  await plain(path)
  const fd = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    check(stamp(before) === stamp(await fd.stat({ bigint: true })))
    await read(fd)
    check(stamp(before) === stamp(await stat(path)))
  } finally { await fd.close() }
}

async function readAt(fd, bytes, start) {
  for (let n = 0; n < bytes.length;) {
    const { bytesRead } = await fd.read(bytes, n, bytes.length - n, start + n)
    check(bytesRead > 0)
    n += bytesRead
  }
  return bytes
}

async function copy(fd, start, file, scratch, write) {
  const sum = createHash('sha256')
  for (let n = 0; n < file.size; n += scratch.length) {
    const chunk = await readAt(fd, scratch.subarray(0, file.size - n), start + n)
    sum.update(chunk)
    await write(chunk)
  }
  check(sum.digest('hex') === file.sha256)
}

// The base commit stays on the Mac; frozen worker candidates have no commit.
export async function packInput(retainedDir, manifest, destFile) {
  const keys = ['digest', 'files']
  if (Object.hasOwn(manifest, 'baseCommit')) {
    check(typeof manifest.baseCommit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(manifest.baseCommit))
    keys.push('baseCommit')
  }
  check(shape(manifest, keys))
  const { files, digest: inputDigest } = manifest
  const { entries, total } = validate(files, inputDigest)
  const source = await directory(resolve(retainedDir)), dest = await target(destFile)
  check(source !== '/' && !fold(dest).startsWith(fold(source) + '/'))
  check((await manifestTree(source)).digest === inputDigest)
  const table = header(entries), scratch = Buffer.alloc(128 * 1024)
  const sum = createHash('sha256')
  const out = await fs.open(dest, 'wx', 0o600)
  const write = bytes => { sum.update(bytes); return out.writeFile(bytes) }
  let owner
  try {
    owner = await out.stat({ bigint: true })
    await write(table)
    for (const file of entries) {
      await regular(join(source, file.path), file.size, file.mode, fd => copy(fd, 0, file, scratch, write))
    }
    await out.sync()
    const current = await stat(dest), size = table.length + total
    check(same(owner, current) && current.nlink === 1n && current.size === BigInt(size))
    return { size, digest: sum.digest('hex') }
  } catch (error) {
    if (owner && same(owner, await stat(dest).catch(() => null))) await fs.unlink(dest)
    throw error
  } finally { await out.close() }
}

// Validate the complete frame and every payload before creating any paths.
async function inspect(fd, size, expected, inputDigest, scratch) {
  const prefix = await readAt(fd, Buffer.alloc(8), 0)
  const length = prefix.readUInt32BE(4), start = 8 + length
  check(prefix.subarray(0, 4).equals(magic) && length <= maxTable && start <= size)
  const table = await readAt(fd, Buffer.alloc(length), 8)
  const files = []
  for (let i = 0; i < length;) {
    check(i + 40 <= length && files.length < limits.files)
    const next = i + 40 + table.readUInt16BE(i)
    check(next <= length && next - i <= 40 + 1024)
    files.push({ path: utf8.decode(table.subarray(i + 40, next)), mode: table.readUInt16BE(i + 2),
      size: table.readUInt32BE(i + 4), sha256: table.toString('hex', i + 8, i + 40) })
    i = next
  }
  const { entries, total } = validate(files, inputDigest)
  check(start + total === size)
  const sum = createHash('sha256').update(prefix).update(table)
  let offset = start
  for (const file of entries) {
    await copy(fd, offset, file, scratch, chunk => sum.update(chunk))
    offset += file.size
  }
  check(sum.digest('hex') === expected)
  return { entries, start }
}

export async function unpackInput(archiveFile, expected, destDir) {
  check(shape(expected, ['size', 'digest', 'inputDigest']))
  const { size, digest: archiveDigest, inputDigest } = expected
  check(hash(archiveDigest) && hash(inputDigest) && Number.isSafeInteger(size) && size >= 8 && size <= 8 + maxTable + limits.bytes)
  const dest = await target(destDir), scratch = Buffer.alloc(128 * 1024)
  const owned = new Map()
  async function prepare(dir) {
    if (!owned.has(dir)) {
      await prepare(dirname(dir))
      await fs.mkdir(dir, { mode: 0o700 })
      owned.set(dir, await stat(dir))
    }
    check(owned.get(dir).isDirectory() && same(owned.get(dir), await stat(dir)))
    await plain(dir)
  }
  try {
    await regular(await target(archiveFile), size, null, async fd => {
      const { entries, start } = await inspect(fd, size, archiveDigest, inputDigest, scratch)
      await fs.mkdir(dest, { mode: 0o700 })
      owned.set(dest, await stat(dest))
      let offset = start
      for (const file of entries) {
        const path = join(dest, file.path)
        await prepare(dirname(path))
        const out = await fs.open(path, 'wx', file.mode & 0o777)
        try {
          owned.set(path, await out.stat({ bigint: true }))
          await copy(fd, offset, file, scratch, chunk => out.writeFile(chunk))
        } finally { await out.close() }
        offset += file.size
      }
    })
    await prepare(dest)
    const result = await manifestTree(dest)
    await prepare(dest)
    check(result.digest === inputDigest)
    return result
  } catch (error) {
    // Remove only our own entries, never a replacement or unexpected child.
    for (const [path, owner] of [...owned].reverse()) {
      try {
        await plain(path)
        if (!same(owner, await stat(path))) continue
        if (owner.isDirectory()) await fs.rmdir(path)
        else await fs.unlink(path)
      } catch {} // Preserve the original error and leave uncertain paths alone.
    }
    throw error
  }
}
