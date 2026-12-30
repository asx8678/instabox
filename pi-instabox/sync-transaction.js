// Write-ahead local journal. Both the checkout and the caller's private
// transaction directory must be on one filesystem. No rename ever targets
// a working file: first take custody of an existing inode, then install the
// prepared inode with an exclusive link. Custody files double as crash markers.
import fs, { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { digest, publish } from './storage.js'
import { checkWorkspacePath, limits } from './workspace.js'

const stat = path => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false })
const id = s => s && [s.dev, s.ino, s.birthtimeNs].join(':')
const stamp = s => s && [id(s), s.mode, s.size, s.nlink, s.mtimeNs, s.ctimeNs].join(':')
const drift = path => Error('Local file or directory changed, blocked or replaced: ' + path)
const plain = (path, s) => s?.isDirectory() && fs.realpathSync.native(path).normalize() === path.normalize()

export function directory(path) {
  if (!stat(path)?.isDirectory()) throw drift(path)
  return fs.realpathSync.native(path)
}

export function readBounded(path, before = stat(path), links = 1n, flush = false) {
  if (!before?.isFile() || before.nlink !== links || before.mode & 0o7000n || before.size > limits.bytes) throw drift(path)
  const fd = fs.openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const check = () => {
      if (stamp(before) !== stamp(fs.fstatSync(fd, { bigint: true }))) throw drift(path)
    }
    check()
    const bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset)
      if (!n) throw drift(path)
      offset += n
    }
    if (flush) fs.fsyncSync(fd)
    check()
    return bytes
  } finally { fs.closeSync(fd) }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

function image(s, sha256) {
  return { sha256, size: Number(s.size), perm: Number(s.mode & 0o777n), id: id(s), mtime: String(s.mtimeNs) }
}

function match(file, expected, links = 1n, flush = false) {
  const s = stat(file)
  if (!expected && !s) return
  if (!expected || !s || id(s) !== expected.id || String(s.mtimeNs) !== expected.mtime || Number(s.size) !== expected.size ||
      Number(s.mode & 0o777n) !== expected.perm || fs.realpathSync.native(file).normalize() !== file.normalize() ||
      digest(readBounded(file, s, links, flush)) !== expected.sha256) throw drift(file)
}

function perms(from, mode) {
  if (!from) return mode & 0o777
  const executable = mode === 0o100755
  if (Boolean(from.perm & 0o100) === executable) return from.perm
  // Do not grant read or write access to additional users on a mode change.
  return executable ? from.perm | ((from.perm & 0o444) >> 2) | 0o100 : from.perm & ~0o111
}

function* ancestors(path) {
  let parent = ''
  yield parent
  for (const name of path.split('/').slice(0, -1)) {
    parent = parent ? parent + '/' + name : name
    yield parent
  }
}

export function planChanges(repo, dir, changes, before, after) {
  if (stat(dir)) throw Error('Expected a new local transaction directory.')
  const device = stat(dirname(dir)).dev
  const parents = new Map(), names = new Map()
  function note(path, kind) {
    const key = path.toUpperCase().toLowerCase().normalize(), entry = kind + path
    if (names.has(key) && names.get(key) !== entry) throw Error('Colliding local paths: ' + path)
    names.set(key, entry)
  }
  const entries = changes.map(({ path, from, to }) => {
    note(path, 'file')
    for (const parent of ancestors(path)) {
      if (parents.has(parent)) continue
      note(parent, 'dir')
      const file = join(repo, parent), s = stat(file)
      if (s && !plain(file, s)) throw drift(file)
      if (s && s.dev !== device) throw Error('Local transaction and checkout must be on the same filesystem.')
      if (parents.size >= limits.files * 2) throw Error('Too many local directories.')
      parents.set(parent, id(s) ?? null)
    }
    const file = join(repo, path), s = stat(file)
    if (from) {
      if (!s || (s.mode & 0o100n ? 0o100755 : 0o100644) !== from.mode || s.size !== BigInt(from.size)) throw drift(file)
      from = image(s, from.sha256)
    }
    match(file, from)
    if (to) to = { sha256: to.sha256, size: to.size, perm: perms(from, to.mode) }
    return { path, from, to }
  })
  return { repo, root: id(stat(repo)), parent: id(stat(dirname(dir))), before, after, entries, parents: [...parents] }
}

export function claim(plan, dir) {
  if (!plain(dirname(dir), stat(dirname(dir))) || id(stat(dirname(dir))) !== plan.parent ||
      !plain(plan.repo, stat(plan.repo)) || id(stat(plan.repo)) !== plan.root) throw drift(dir)
  fs.mkdirSync(dir, { mode: 0o700 }) // exclusive, under the caller's private parent
  plan.owner = id(stat(dir))
}

export function checkOwner(plan, dir) {
  if (!plain(dir, stat(dir)) || id(stat(dir)) !== plan.owner) throw drift(dir)
}

export async function approve(plan, undo, confirm, context, signal) {
  const show = f => f ? `${f.sha256.slice(0, 12)} (${f.perm.toString(8)})` : 'absent'
  const lines = plan.entries.map(({ path, from, to }) => {
    if (undo) [from, to] = [to, from]
    const kind = !from ? 'add' : !to ? 'delete' : from.sha256 === to.sha256 ? 'mode' : 'modify'
    return `${kind} ${JSON.stringify(path)}: ${show(from)} -> ${show(to)}`
  })
  const hashes = [plan.before.slice(0, 12), plan.after.slice(0, 12)]
  if (undo) hashes.reverse()
  const message = [context, `${undo ? 'Undo' : 'Apply'} local sync ${hashes.join(' -> ')} in ${plan.repo}?`,
    ...(lines.length ? lines : ['No file changes; advance baseline.'])].join('\n')
  signal?.throwIfAborted()
  if (typeof confirm !== 'function' || await confirm(message) !== true) throw Error('Local sync not confirmed.')
  signal?.throwIfAborted()
}

function save(dir, plan, state, undo = false, replace = true) {
  checkOwner(plan, dir)
  const record = { plan, state, undo }
  publish(join(dir, 'journal'), { record, checksum: digest(JSON.stringify(record)) }, replace)
}

function load(dir) {
  if (!stat(dir)) return null
  if (!stat(dir).isDirectory()) throw drift(dir)
  const file = join(dir, 'journal')
  if (!stat(file)) return null
  const { record, checksum } = JSON.parse(readBounded(file))
  const { plan, state } = record
  if (digest(JSON.stringify(record)) !== checksum || plan.owner !== id(stat(dir)) ||
      !['pending', 'applied', 'aborted', 'undone'].includes(state) || plan.entries.length > 2 * limits.files)
    throw Error('Invalid local transaction record.')
  for (const { path } of plan.entries) checkWorkspacePath(path)
  for (const [path] of plan.parents) if (path !== '') checkWorkspacePath(path)
  return record
}

export async function transactionState(dir) {
  return load(dir)?.state ?? 'missing'
}

function guard(plan, dir, parents, path) {
  if (id(stat(dir)) !== plan.owner || id(stat(plan.repo)) !== plan.root) throw drift(dir)
  for (const parent of ancestors(path)) {
    const file = join(plan.repo, parent), s = stat(file)
    if (!plain(file, s) || id(s) !== parents.get(parent)) throw drift(file)
  }
  return join(plan.repo, path)
}

// Missing parents are created exclusively and receipted separately. A crash
// before a receipt never authorizes us to adopt or remove that directory.
function directories(plan, dir, mode) {
  const parents = new Map()
  for (const [i, [path, original]] of plan.parents.entries()) {
    const file = join(plan.repo, path), marker = join(dir, 'dir-' + i)
    let owner = original
    if (!owner && mode === 'create') {
      if (stat(file)) throw drift(file)
      fs.mkdirSync(file, { mode: 0o700 })
      owner = id(stat(file))
      syncDir(dirname(file))
      publish(marker, owner)
    } else if (!owner && (mode === 'recover' || mode === 'resume')) {
      // No receipt means no authorized file mutation below this parent.
      // Leave even an empty directory alone if mkdir was interrupted.
      if (!stat(marker)) { parents.set(path, null); continue }
      if (mode !== 'resume' || stat(file)) owner = JSON.parse(readBounded(marker))
    }
    const s = stat(file)
    if (owner ? !plain(file, s) || id(s) !== owner : s) throw drift(file)
    parents.set(path, owner)
  }
  return parents
}

function prepare(dir, after, entries) {
  for (const [i, entry] of entries.entries()) {
    const { path, to } = entry
    if (!to) continue
    const source = join(after, path), target = join(dir, 'new-' + i)
    if (fs.realpathSync.native(source).normalize() !== source.normalize() || stat(source).size !== BigInt(to.size)) throw drift(source)
    const bytes = readBounded(source)
    if (digest(bytes) !== to.sha256) throw drift(source)
    const fd = fs.openSync(target, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, bytes)
      fs.fchmodSync(fd, to.perm)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    const s = stat(target)
    entry.to = image(s, to.sha256)
    entry.prepared = stamp(s)
  }
}

function take(target, saved, expected) {
  const file = target()
  match(file, expected)
  if (stat(saved)) throw drift(saved)
  fs.renameSync(target(), saved)
  syncDir(dirname(saved))
  syncDir(dirname(file))
  match(saved, expected, 1n, true) // catch racing replacements and flush the preimage
}

function install(saved, target, expected) {
  match(saved, expected)
  const file = target()
  fs.linkSync(saved, file) // fails rather than replacing a concurrent addition
  syncDir(dirname(file))
  match(file, expected, 2n)
  fs.unlinkSync(saved)
  syncDir(dirname(saved))
  match(file, expected)
}

export async function applyChanges(plan, dir, after, signal, verify) {
  checkOwner(plan, dir)
  prepare(dir, after, plan.entries)
  // Recheck *all* targets before publishing intent or touching even the
  // first path. A full capture alone cannot detect same-byte replacements
  // or unrelated untracked files that now occupy an addition.
  directories(plan, dir, 'check')
  for (const { path, from } of plan.entries) match(join(plan.repo, path), from)
  signal?.throwIfAborted()
  syncDir(dirname(dir))
  save(dir, plan, 'pending', false, false)
  const parents = directories(plan, dir, 'create')
  for (const [i, { path, from, to }] of plan.entries.entries()) {
    await setImmediate()
    signal?.throwIfAborted()
    const target = () => guard(plan, dir, parents, path)
    if (from) take(target, join(dir, 'old-' + i), from)
    if (to) install(join(dir, 'new-' + i), target, to)
  }
  await verify()
  for (const [i, { path, from, to }] of plan.entries.entries()) {
    match(guard(plan, dir, parents, path), to)
    if (from) match(join(dir, 'old-' + i), from)
  }
  signal?.throwIfAborted()
  save(dir, plan, 'applied')
}

// Infer progress only from custody of known inodes. Any uncertain drift
// (including a missing installed file) requires manual review, never a write.
function reversal(record, dir, parents, i) {
  const { plan, state, undo } = record
  const { path, from, to, prepared } = plan.entries[i]
  const old = join(dir, 'old-' + i), next = join(dir, 'new-' + i), spent = join(dir, 'spent-' + i)
  const saved = stat(old), staged = stat(next), removed = stat(spent)
  if (removed) {
    if (!undo || !to) throw drift(spent)
    match(spent, to)
  }
  if (state === 'pending') {
    if (from && !saved) {
      // A consumed stage proves the old inode must have been taken. Only
      // an interrupted reversal could legitimately have released it.
      if (to && stamp(staged) !== prepared && !(undo && removed)) throw drift(old)
      return // untouched, or already restored
    }
    if (!from && stamp(staged) === prepared) return // addition never installed
    if (!from && undo && removed) return // addition already undone
  }
  const target = () => guard(plan, dir, parents, path)
  const file = target()
  if (from && undo && saved?.nlink === 2n) {
    match(old, from, 2n)
    match(file, from, 2n)
    return () => { fs.unlinkSync(old); syncDir(dir) }
  }
  if (from) match(old, from)
  const waiting = state === 'pending' && to && staged && stamp(staged) === prepared
  const installed = to && !waiting && !removed
  if (staged && installed) match(next, to, 2n)
  match(file, installed ? to : null, staged ? 2n : 1n)
  return () => {
    if (installed) {
      if (staged) { fs.unlinkSync(next); syncDir(dir) }
      take(target, spent, to)
    }
    if (from) install(old, target, from)
  }
}

export async function rollback(repo, dir, confirm, context, signal, verifyGit) {
  const record = load(dir)
  if (!record || !['pending', 'applied'].includes(record.state) || record.plan.repo !== repo || record.plan.root !== id(stat(repo)))
    throw Error('No recoverable local transaction for this checkout.')
  const { plan } = record
  const inspect = () => {
    const parents = directories(plan, dir, record.undo ? 'resume' : 'recover')
    for (const i of plan.entries.keys()) reversal(record, dir, parents, i)
    return parents
  }
  await verifyGit(plan.git)
  inspect()
  await approve(plan, true, confirm, context, signal)
  await verifyGit(plan.git)
  signal?.throwIfAborted()
  if (JSON.stringify(record) !== JSON.stringify(load(dir))) throw drift(dir)
  const parents = inspect()
  save(dir, plan, 'pending', true)
  for (let i = plan.entries.length - 1; i >= 0; i--) {
    await setImmediate()
    signal?.throwIfAborted()
    reversal(record, dir, parents, i)?.()
  }
  for (const [path, original] of plan.parents.toReversed()) {
    if (original || !parents.get(path)) continue
    const file = join(repo, path)
    if (id(stat(file)) !== parents.get(path)) throw drift(file)
    try { fs.rmdirSync(file); syncDir(dirname(file)) }
    catch (e) { if (e.code !== 'ENOTEMPTY') throw e }
  }
  save(dir, plan, record.state === 'applied' || record.undo ? 'undone' : 'aborted', true)
}
