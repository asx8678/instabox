// Shared by the client and the fixed stdin program. No Git, shell or image service.
import { constants, watch } from 'node:fs'
import fs from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { digest } from '../storage.js'
import { checkWorkspaceBytes, checkWorkspacePath, limits, manifestTree } from '../workspace.js'
import { validateManifest } from '../transfer.js'

export const pageSize = 2 * 1024 * 1024 // base64 + exec JSON must fit in 4 MiB
export const maxManifest = limits.files * (2 * 1024 + 160) + 2
export const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
export function requireSync(ok) {
  if (!ok) throw Error('Invalid or changed sync data.')
}
export function generation(id) {
  requireSync(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
  return id
}

export async function plain(dir) {
  requireSync(isAbsolute(dir) && dir === resolve(dir) && (await fs.lstat(dir)).isDirectory())
  const real = await fs.realpath(dir)
  const expected = process.platform === 'darwin' ? dir.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : dir
  requireSync(process.platform === 'darwin' ? real.normalize() === expected.normalize() : real === expected)
  return real
}

// Bound directories (including empty ones) and preserve on-disk spellings for
// decomposed UTF-8. manifestTree applies the protected workspace content rules.
export async function scan(dir, expected, onDirectory) {
  const root = await plain(dir), paths = new Map()
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let nodes = 0
  async function visit(rel) {
    if (onDirectory) onDirectory(await plain(join(root, rel)))
    const entries = await fs.opendir(join(root, rel), { encoding: 'buffer' })
    for await (const entry of entries) {
      requireSync(++nodes <= 8 * limits.files)
      const path = (rel ? rel + '/' : '') + decode.decode(entry.name)
      checkWorkspacePath(path)
      if (entry.isDirectory()) await visit(path)
      else {
        requireSync(entry.isFile() && paths.size < limits.files)
        paths.set(path.normalize(), join(root, path))
      }
    }
  }
  await visit('')
  const tree = await manifestTree(root)
  requireSync(expected === undefined || tree.digest === expected)
  validateManifest(tree.files, tree.digest)
  async function read(file) {
    const path = paths.get(file.path)
    requireSync(path && await fs.realpath(path) === path)
    const fd = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const s = await fd.stat()
      requireSync(s.isFile() && s.nlink === 1 && s.size === file.size && !(s.mode & 0o7000))
      const bytes = Buffer.alloc(file.size)
      for (let n = 0; n < bytes.length;) {
        const { bytesRead } = await fd.read(bytes, n, bytes.length - n)
        requireSync(bytesRead > 0)
        n += bytesRead
      }
      requireSync(digest(bytes) === file.sha256)
      return bytes
    } finally { await fd.close() }
  }
  return { ...tree, read }
}

// A delta is a concatenation of missing blobs in first-manifest-occurrence
// order. Renames, mode-only changes and repeated bytes need no payload.
export function missing(files, known) {
  const seen = new Set(known), result = []
  for (const file of files) {
    if (!seen.has(file.sha256)) result.push(file)
    seen.add(file.sha256)
  }
  return result
}
export async function payload(tree, files) {
  const parts = []
  for (const file of files) parts.push(await tree.read(file))
  return Buffer.concat(parts)
}

// On the Linux VM, pin the checked parent while creating each child so a
// concurrent rename cannot redirect writes through a substituted symlink.
async function create(path, owner, make) {
  const dir = dirname(path), real = await plain(dir)
  const parent = await fs.open(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const now = await parent.stat({ bigint: true })
    requireSync(owner.dev === now.dev && owner.ino === now.ino)
    const pinned = process.platform === 'linux' ? '/proc/self/fd/' + parent.fd : dir
    requireSync(await fs.realpath(pinned) === real)
    return await make(join(pinned, basename(path)))
  } finally { await parent.close() }
}

// Neither delete nor replace anything, even on failure. A failed transfer may
// leave an unreferenced generation, never an overwritten concurrent edit.
export async function materialize(dest, files, expected, base, bytes) {
  validateManifest(files, expected)
  const old = new Map(base?.files.map(f => [f.sha256, f]))
  const blobs = new Map()
  let offset = 0
  for (const file of missing(files, [])) {
    const prior = old.get(file.sha256)
    const content = prior ? await base.read(prior) : bytes.subarray(offset, offset + file.size)
    if (!prior) offset += file.size
    requireSync(content.length === file.size && digest(content) === file.sha256)
    checkWorkspaceBytes(content)
    blobs.set(file.sha256, content)
  }
  // A repeated hash with a forged smaller size must not amplify disk writes.
  requireSync(files.every(file => blobs.get(file.sha256).length === file.size))
  requireSync(offset === bytes.length && isAbsolute(dest) && resolve(dest) === dest)
  const parent = dirname(dest)
  const dirs = new Map([[parent, await fs.lstat(parent, { bigint: true })]])
  async function prepare(dir) {
    if (!dirs.has(dir)) {
      const owner = await prepare(dirname(dir))
      const info = await create(dir, owner, async path => {
        await fs.mkdir(path, { mode: 0o700 })
        return fs.lstat(path, { bigint: true })
      })
      dirs.set(dir, info)
    }
    return dirs.get(dir)
  }
  requireSync(parent !== dest)
  await prepare(dest)
  for (const file of files) {
    const path = join(dest, file.path)
    const owner = await prepare(dirname(path))
    const fd = await create(path, owner, target => fs.open(target, 'wx', 0o600))
    try {
      await fd.writeFile(blobs.get(file.sha256))
      await fd.chmod(file.mode & 0o777)
    } finally { await fd.close() }
  }
  const now = await fs.lstat(dest, { bigint: true }), owner = dirs.get(dest)
  requireSync(owner.dev === now.dev && owner.ino === now.ino)
  await scan(dest, expected)
}

function page(tree, bytes, offset) {
  requireSync(Number.isSafeInteger(offset) && offset >= 0 && offset % pageSize === 0 && offset < bytes.length)
  return { digest: tree.digest, total: bytes.length, data: bytes.toString('base64', offset, offset + pageSize) }
}

// One passive wait, never an exec poll loop. A quiet filesystem is a hint,
// not proof that a task has ended: only the normal verified pull may stage it.
// Subscribe to plain directories individually, not through recursive links.
async function waitForEdits(dir, baseline) {
  const end = performance.now() + 300_000
  for (;;) {
    const remaining = end - performance.now()
    if (remaining <= 0 || !await waitForQuiet(dir, baseline, remaining)) return { digest: baseline }
    const { digest } = await scan(dir)
    if (digest !== baseline) return { digest }
    // A touch or new empty directory changes no tracked bytes. Rebuild the
    // subscriptions (including new directories) under the original deadline.
  }
}

async function waitForQuiet(dir, baseline, remaining) {
  const watchers = []
  const event = Promise.withResolvers()
  let quiet
  const deadline = setTimeout(() => event.resolve(false), remaining)
  const changed = () => {
    clearTimeout(quiet)
    quiet = setTimeout(() => event.resolve(true), 3000)
  }
  try {
    const initial = await scan(dir, undefined, path => {
      requireSync(watchers.length < limits.files * 2)
      watchers.push(watch(path, changed).on('error', () => event.resolve(null)))
    })
    // Catch edits made between upload and the first subscription.
    if (initial.digest !== baseline) changed()
    const settled = await event.promise
    requireSync(settled !== null)
    return settled
  } finally {
    for (const watcher of watchers) watcher.close()
    clearTimeout(quiet)
    clearTimeout(deadline)
  }
}

async function handle(home, request, bytes) {
  await plain(home)
  const root = join(home, 'piib-sync')
  const { op, id, expected, offset, previous, files, have } = request
  const dir = join(root, generation(id))
  if (op === 'push' && previous === null) {
    try { await fs.mkdir(root, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  await plain(root)
  if (op === 'watch') {
    requireSync(bytes.length === 0 && hash(request.baseline))
    return waitForEdits(dir, request.baseline)
  }
  if (op === 'push') {
    let base
    if (previous !== null) {
      requireSync(hash(previous.digest) && previous.id !== id)
      base = await scan(join(root, generation(previous.id)), previous.digest)
    }
    await materialize(dir, files, expected, base, bytes)
    if (base) await scan(join(root, previous.id), previous.digest)
    return { digest: expected, transferredBytes: bytes.length }
  }
  requireSync(bytes.length === 0 && (hash(expected) || (op === 'manifest' && offset === 0 && expected === undefined)))
  const tree = await scan(dir, expected)
  if (op === 'manifest') return page(tree, Buffer.from(JSON.stringify(tree.files)), offset)
  if (op === 'read') {
    requireSync(Array.isArray(have) && have.length <= limits.files && have.every(hash))
    return page(tree, await payload(tree, missing(tree.files, have)), offset)
  }
  requireSync(op === 'verify')
  return { digest: tree.digest }
}

export async function serve(home, packet) {
  const [header, data] = packet.split('.')
  const request = JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
  const result = await handle(home, request, Buffer.from(data, 'base64'))
  process.stdout.write(JSON.stringify({ request: digest(packet), ...result }))
}
