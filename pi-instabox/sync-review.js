// Private, quiescent staging trees, as in workspace.js. Git is only used at
// preparation time. Afterwards the entire worktree (including .git) is input,
// not authority; only saved conflict numbers authorize individual changes.
import { isUtf8 } from 'node:buffer'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { digest, publish } from './storage.js'
import { checkWorkspacePath, limits, manifestTree } from './workspace.js'
import { reviewGit } from './sync-review-git.js'

const same = (a, b) => a?.mode === b?.mode && a?.sha256 === b?.sha256
const pin = file => file ? { mode: file.mode, size: file.bytes.length, sha256: file.sha256 } : null
const worktree = dir => join(dir, 'worktree')
const maxState = 16 * 1024 * 1024
const changed = () => { throw Error('Review changed or unsafe. Start a new review.') }

async function directory(path, privateDir = false) {
  if (!isAbsolute(path)) throw Error('Expected an absolute review path.')
  path = resolve(path)
  const stat = await fs.lstat(path)
  if (!stat.isDirectory() || (privateDir && ((stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid())))
    throw Error('Expected a plain, private review directory.')
  return fs.realpath(path)
}

// Check each ancestor before descent. Never mkdir recursively through a manual
// edit, or open devices, links, shared inodes or arbitrarily large files.
async function location(root, path, create = false) {
  if (!(await fs.lstat(root)).isDirectory()) changed()
  let parent = root
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part)
    if (create) await fs.mkdir(parent, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
    if (!(await fs.lstat(parent)).isDirectory()) changed()
  }
  if ((await fs.realpath(parent)).normalize() !== parent.normalize()) changed()
  return join(root, path)
}

async function read(file, max = limits.bytes) {
  const before = await fs.lstat(file, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.mode & 0o7000n || before.size > max) changed()
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const bytes = Buffer.alloc(Number(before.size))
    for (let n = 0; n < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, n, bytes.length - n)
      if (!bytesRead) changed()
      n += bytesRead
    }
    const after = await fd.stat({ bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) changed()
    return { mode: before.mode & 0o100n ? 0o100755 : 0o100644, bytes, sha256: digest(bytes),
      identity: [before.dev, before.ino, before.mtimeNs, before.mode].join(':') }
  } finally { await fd.close() }
}

async function write(file, { bytes, mode }) {
  const fd = await fs.open(file, 'wx', 0o600)
  try {
    await fd.writeFile(bytes)
    await fd.chmod(mode & 0o777)
  } finally { await fd.close() }
}

async function snapshot(root) {
  const { files } = await manifestTree(root), data = new Map()
  for (const entry of files) {
    const value = await read(await location(root, entry.path), entry.size)
    if (!same(value, entry)) changed()
    data.set(entry.path, value)
  }
  return data
}

// Reject ambiguous names *across* the three trees, including file/directory
// replacements. Such conflicts cannot be safely resolved one path at a time.
function checkNames(paths) {
  const seen = new Map(), dirs = new Set()
  for (const path of paths) {
    checkWorkspacePath(path)
    if (path !== path.normalize()) changed()
    let prefix = ''
    for (const name of path.split('/')) {
      prefix = prefix ? prefix + '/' + name : name
      const key = prefix.toUpperCase().toLowerCase().normalize()
      if (seen.has(key) && seen.get(key) !== prefix) throw Error('Colliding review paths.')
      seen.set(key, prefix)
      if (prefix !== path) dirs.add(prefix)
      if (dirs.size > 8 * limits.files) throw Error('Review directory limit exceeded.')
    }
  }
  for (const path of paths) if (dirs.has(path)) throw Error('File/directory review conflict.')
  return dirs
}

function budget() {
  let count = 0, size = 0
  return ({ output }) => {
    if (output === null) return
    if (![0o100644, 0o100755].includes(output.mode) || !Number.isSafeInteger(output.size) || output.size < 0) changed()
    size += output.size
    if (++count > limits.files || size > limits.bytes) throw Error('Merged workspace exceeds file or byte limit.')
  }
}

async function combine(git, base, local, remote) {
  if (same(base, remote) || same(local, remote)) return { file: local }
  if (same(base, local)) return { file: remote }
  let file = local ?? remote, reason
  if (!base) reason = 'add/add'
  else if (!local || !remote) reason = 'modify/delete'
  else if (local.mode !== remote.mode) reason = 'mode'
  else if ([base, local, remote].some(f => f.bytes.includes(0) || !isUtf8(f.bytes))) reason = 'binary'
  else {
    const { bytes, conflict } = await git.merge(local.bytes, base.bytes, remote.bytes)
    file = { bytes, mode: local.mode, sha256: digest(bytes) }
    if (conflict) reason = 'overlap'
  }
  return { file, reason }
}

function save(dir, state, replace = false) {
  const json = JSON.stringify(state)
  if (Buffer.byteLength(json) > maxState - 128) throw Error('Review state too large.')
  publish(join(dir, 'review.json'), { state, digest: digest(json) }, replace)
}

function info(dir, records) {
  return {
    worktree: worktree(dir),
    changed: records.filter(r => r.changed).map(r => r.path),
    conflicts: records.filter(r => r.conflict).map(({ path, conflict: { number, reason } }) => ({ path, reason, number })),
  }
}

export async function prepareReview({ dir, base, local, remote }) {
  dir = await directory(dir, true)
  const roots = await Promise.all([base, local, remote].map(path => directory(path)))
  if ((await fs.readdir(dir)).length || roots.some(root => dir === root || dir.startsWith(root + '/')))
    throw Error('Expected an empty review directory outside the inputs.')
  const [before, ours, theirs] = await Promise.all(roots.map(snapshot))
  const paths = [...new Set([...before.keys(), ...ours.keys(), ...theirs.keys()])]
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  checkNames(paths)
  const git = await reviewGit(dir, ours), records = [], files = new Map(), account = budget()
  let number = 0
  for (const path of paths) {
    const b = before.get(path), l = ours.get(path), r = theirs.get(path)
    const { file, reason } = await combine(git, b, l, r)
    const record = { path, changed: !same(b, r), output: pin(file) }
    account(record)
    if (reason) {
      record.conflict = { number: ++number, reason, local: pin(l), remote: pin(r) }
      if (l) await write(join(dir, number + '.local'), l)
      if (r) await write(join(dir, number + '.remote'), r)
    }
    if (file) files.set(path, file)
    records.push(record)
  }
  await git.createWorktree()
  for (const [path, file] of files) await write(await location(worktree(dir), path, true), file)
  const pointer = pin(await read(join(worktree(dir), '.git'), 8192))
  save(dir, { records, pointer })
  return info(dir, records)
}

async function load(dir) {
  if (await directory(worktree(dir)) !== worktree(dir)) changed()
  const { state, digest: hash } = JSON.parse((await read(join(dir, 'review.json'), maxState)).bytes)
  if (hash !== digest(JSON.stringify(state)) || !same(state.pointer, await read(join(worktree(dir), '.git'), 8192))) changed()
  const paths = state.records.map(r => r.path)
  if (paths.length > 3 * limits.files || paths.length !== new Set(paths).size) changed()
  const dirs = checkNames(paths)
  state.records.forEach(budget())
  return { state, dirs }
}

export async function reviewInfo(dir) {
  dir = await directory(dir, true)
  return info(dir, (await load(dir)).state.records)
}

async function exclusive(dir, fn) {
  dir = await directory(dir, true)
  const lock = join(dir, 'lock')
  await fs.mkdir(lock, { mode: 0o700 })
  try { return await fn(dir, await load(dir)) } finally { await fs.rm(lock, { recursive: true, force: true }) }
}

// An editor may save after the comparison. Never unlink or rename over its
// work. Take custody in a fresh private directory; keep the old inode even
// on success (an open editor may still have that inode). A racing create at
// the vacated path wins over our exclusive installation.
async function selectSide(dir, number, path, current, selected) {
  if (same(current, selected)) return
  const temp = join(dir, 'lock', 'selected')
  if (selected) await write(temp, selected)
  const saved = join(await fs.mkdtemp(join(dir, `prior-${number}-`)), 'preview')
  await fs.rename(path, saved)
  try {
    const prior = await read(saved)
    if (prior.identity !== current.identity || !same(prior, current)) changed()
    if (selected) {
      await fs.link(temp, path)
      await fs.unlink(temp)
      if (!same(await read(path), selected)) changed()
    } else if (await fs.lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })) changed()
  } catch (error) {
    // Restore only into an empty slot. Never remove the concurrent winner.
    let restored = false
    try {
      if ((await fs.lstat(saved)).isFile()) {
        await fs.link(saved, path)
        await fs.unlink(saved)
        restored = true
      }
    } catch { /* Keep the displaced inode in private custody. */ }
    throw Error(restored ? 'Concurrent review edit preserved in the worktree. Inspect it before resolving.' :
      `Review changed. Check the worktree and preserved preview at ${saved}.`, { cause: error })
  }
}

export async function resolveReview({ dir, number, choice }) {
  if (!Number.isSafeInteger(number) || number < 1 || !['local', 'remote', 'edited'].includes(choice))
    throw Error('Invalid conflict selection.')
  return exclusive(dir, async (dir, { state }) => {
    const record = state.records.find(r => r.conflict?.number === number)
    if (!record) throw Error('Unknown or already resolved conflict.')
    const path = await location(worktree(dir), record.path)
    const current = await read(path)
    if (choice === 'edited') {
      if (same(current, record.output) || /^[^\S\n\r\u2028\u2029]*(?:<{7}|={7}|>{7}|\|{7})/m.test(current.bytes.toString()))
        throw Error('Expected a manual edit without conflict markers.')
      // Apply the same LFS and secret checks as a normal workspace before
      // irrevocably accepting the manual choice.
      await write(join(dir, 'lock', 'edited'), current)
      await manifestTree(join(dir, 'lock'))
      record.output = pin(current)
      state.records.forEach(budget())
    } else {
      // Do not clobber an in-progress manual edit, even for a side choice.
      if (!same(current, record.output)) changed()
      const selected = record.conflict[choice]
      record.output = selected
      state.records.forEach(budget())
      const side = selected ? await read(join(dir, `${number}.${choice}`)) : null
      if (!same(side, selected)) changed()
      await selectSide(dir, number, path, current, side)
    }
    delete record.conflict
    save(dir, state, true)
    return info(dir, state.records)
  })
}

// Walk the actual directory too: an unexpected file is an unapproved edit,
// not something to quietly omit. The Git pointer was checked as opaque bytes.
async function verified(root, { records, pointer }, dirs) {
  if (await directory(root) !== root || !same(pointer, await read(join(root, '.git'), 8192))) changed()
  const expected = new Map(records.filter(r => r.output).map(r => [r.path, r.output]))
  const files = new Map(), seen = new Set()
  async function visit(parent) {
    for await (const entry of await fs.opendir(join(root, parent), { encoding: 'buffer' })) {
      if (!isUtf8(entry.name)) changed()
      const path = join(parent, entry.name.toString()).normalize()
      if (path === '.git') continue
      if (seen.has(path)) changed()
      seen.add(path)
      const file = await location(root, path)
      if (dirs.has(path)) {
        if (!(await fs.lstat(file)).isDirectory()) changed()
        await visit(path)
      } else {
        const pin = expected.get(path)
        if (!pin) changed()
        const value = await read(file, pin.size)
        if (!same(value, pin)) changed()
        files.set(path, value)
      }
    }
  }
  await visit('')
  if (files.size !== expected.size) changed()
  return files
}

function reviewDigest(records) {
  const files = records.filter(r => r.output).map(({ path, output }) => ({ path, ...output }))
  return digest(JSON.stringify(files))
}

export async function verifyReview(dir, expected, patches) {
  return exclusive(dir, async (dir, { state, dirs }) => {
    await verified(worktree(dir), state, dirs)
    for (const patch of patches) {
      if ((await read(patch.path, 4 * limits.bytes)).sha256 !== patch.digest) return false
    }
    return !state.records.some(r => r.conflict) && reviewDigest(state.records) === expected
  })
}

export async function exportReview(dir, dest) {
  return exclusive(dir, async (dir, { state, dirs }) => {
    const { records } = state
    if (records.some(r => r.conflict)) throw Error('Resolve all review conflicts before export.')
    if (!isAbsolute(dest)) throw Error('Expected an absolute export path.')
    dest = join(await directory(dirname(resolve(dest))), basename(resolve(dest)))
    if (dest === dir || dest.startsWith(dir + '/')) throw Error('Export outside the review directory.')
    const files = await verified(worktree(dir), state, dirs)
    await fs.mkdir(dest, { mode: 0o700 })
    const owner = await fs.lstat(dest)
    try {
      for (const [path, file] of files) await write(await location(dest, path, true), file)
      const result = await manifestTree(dest)
      if (result.digest !== reviewDigest(records)) changed()
      // Do not report a stale export if a reviewer edited while we copied.
      await verified(worktree(dir), state, dirs)
      return result
    } catch (e) {
      const now = await fs.lstat(dest).catch(() => null)
      if (now?.dev === owner.dev && now.ino === owner.ino) await fs.rm(dest, { recursive: true, force: true })
      throw e
    }
  })
}
