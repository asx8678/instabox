// Offline pilot: a trusted local Git checkout and private, quiescent staging
// directories. Metadata checks detect changes, not hostile concurrent writers.
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { digest } from './storage.js'

export const limits = Object.freeze({ files: 2000, bytes: 33554432 })
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const run = promisify(execFile)

// Never ask Git to refresh, diff, filter or check out working files. Keep the
// user's global ignore rules, but not ambient GIT_DIR, index, pathspecs, etc.
async function git(cwd, args, input) {
  const { PATH, HOME, XDG_CONFIG_HOME } = process.env
  const task = run('git', [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], {
    cwd, encoding: 'buffer', timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    env: { PATH, HOME, XDG_CONFIG_HOME, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
  })
  task.child.stdin?.on('error', () => {}) // Early exit is reported by execFile.
  task.child.stdin?.end(input)
  try {
    const { stdout, stderr } = await task
    if (!stderr.length) return utf8.decode(stdout)
  } catch {}
  throw Error('Cannot inspect Git workspace with ' + args[0] + '.')
}

// Fail closed on project-local configuration, runtime state, dependencies and
// common credential names. This is not a substitute for operator review.
const excluded = /^(?:node_modules|vendor|venv|__pycache__|dist|build|target|coverage|sessions?|mesh|cache|git~1)$/i
const sensitive = /(?:^|[._-])(?:secrets?|credentials?|tokens?|passwords?|api[-_]?key|id_(?:rsa|dsa|ecdsa|ed25519)|service[-_]?account(?:key)?)(?:[._-]|$)/i
const privateFile = /\.(?:pem|key|p12|pfx|jks|tfstate)$|^(?:auth|models|settings)\.json$|\.local(?:\.|$)|^local\.config/i
export { checkPath as checkWorkspacePath }
function checkPath(path) {
  if (typeof path !== 'string' || !path.isWellFormed() || Buffer.byteLength(path) > 1024 || /[\\:\p{C}\p{Zl}\p{Zp}]/u.test(path))
    throw Error('Unsafe workspace path.')
  for (const name of path.split('/')) {
    if (!name || name.trim() !== name || name.endsWith('.') || (name.startsWith('.') && name !== '.gitignore') ||
        excluded.test(name) || sensitive.test(name) || privateFile.test(name))
      throw Error('Unsafe or excluded workspace path: ' + name)
  }
}

async function selection(repo, untracked) {
  const head = await git(repo, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', 'HEAD^{commit}'])
  const [root, gitDir, baseCommit, end] = head.split('\n')
  if (root !== repo || end !== '' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit))
    throw Error('Expected a repository root with a base commit.')
  const index = await git(repo, ['ls-files', '-z', '-t', '--stage'])
  const paths = index.split('\0').slice(0, -1).map((row) => {
    // H excludes unmerged and skip-worktree entries. Never descend a gitlink.
    const match = /^H 100(?:644|755) [0-9a-f]+ 0\t(.*)$/s.exec(row)
    if (!match) throw Error('Unsupported index entry (conflict, sparse checkout, link or submodule).')
    checkPath(match[1])
    return match[1]
  })
  for (let i = 0; i < untracked.length; i += 100) {
    const batch = untracked.slice(i, i + 100)
    const others = await git(repo, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...batch])
    if (others.split('\0').slice(0, -1).sort().join('\0') !== batch.join('\0'))
      throw Error('Approve only exact, non-ignored untracked files.')
  }
  // Also reject LFS-smudged content selected by repository-local or global
  // attributes. --cached does not read untracked .gitattributes files.
  const names = [...paths, ...untracked]
  if (names.length) {
    const attrs = await git(repo, ['check-attr', '--cached', '--stdin', '-z', 'filter'], names.join('\0') + '\0')
    if (attrs.split('\0').some((value, j) => j % 3 === 2 && value.toLowerCase() === 'lfs'))
      throw Error('Git LFS is not supported.')
  }
  return { head, gitDir, baseCommit, index, paths }
}

const stat = (file) => fs.lstat(file, { bigint: true })
async function directory(dir) {
  dir = resolve(dir)
  if (!(await stat(dir)).isDirectory()) throw Error('Expected a plain workspace directory.')
  return fs.realpath(dir)
}
const sameDirectory = (a, b) => b?.isDirectory() && b.dev === a.dev && b.ino === a.ino
const stamp = (s) => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':')
function unchanged(before, after) {
  if (before !== after) throw Error('Workspace changed during export.')
}

// Preflight every component without following links. Missing index paths are
// working deletions. Plain candidate trees instead include every directory entry.
async function inventory(root, tracked, untracked) {
  const files = [], observed = new Map(), names = new Set()
  let bytes = 0
  async function visit(path, kind, optional = false) {
    const file = join(root, path)
    if (kind === 'parent' && observed.has(file)) return
    let info
    try { info = await stat(file) } catch (e) {
      if (optional && e.code === 'ENOENT') return false
      throw e
    }
    if (info.isSymbolicLink() || (await fs.realpath(file)).normalize() !== file.normalize())
      throw Error('Link or ambiguous workspace path.')
    const normal = path.normalize(), key = normal.toUpperCase().toLowerCase().normalize()
    if (names.has(key)) throw Error('Colliding workspace paths.')
    names.add(key)
    observed.set(file, stamp(info))
    if (info.isDirectory() && kind !== 'file') {
      if (tracked) {
        try {
          await stat(join(file, '.gitattributes'))
          throw Error('Working attributes and LFS are not supported.')
        } catch (e) { if (e.code !== 'ENOENT') throw e }
      } else {
        for (const entry of await fs.readdir(file, { encoding: 'buffer' })) {
          const child = (path ? path + '/' : '') + utf8.decode(entry)
          checkPath(child)
          await visit(child, 'entry')
        }
      }
      return
    }
    if (kind === 'parent' || !info.isFile() || info.nlink !== 1n || (info.mode & 0o7000n))
      throw Error('Expected a regular, unlinked workspace file.')
    const size = Number(info.size), mode = info.mode & 0o100n ? 0o100755 : 0o100644
    bytes += size
    if (files.length >= limits.files || bytes > limits.bytes) throw Error('Workspace exceeds file or byte limit.')
    files.push({ file, path: normal, mode, size })
  }
  async function select(path, optional) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (await visit(parts.slice(0, i).join('/'), 'parent', optional) === false) return
    }
    await visit(path, 'file', optional)
  }
  await visit('', 'parent')
  if (tracked) {
    for (const path of tracked) await select(path, true)
    for (const path of untracked) await select(path, false)
  }
  files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
  async function verify() {
    for (const [file, before] of observed) unchanged(before, stamp(await stat(file)))
  }
  return { files, observed, verify }
}

const privateKey = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/
const token = /\b(?:(?:gh[pousr]_|github_pat_|sk-|ibk_)[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})/
const assignment = /^(?:export +)?\w*(?:api_key|password|secret|access_token) *= *["']?[a-z0-9_+/=-]{8,}/im
export function checkWorkspaceBytes(bytes) {
  if (/^version https?:\/\/git-(?:lfs|media)\.github\.com\/spec\//.test(bytes.subarray(0, 100).toString()))
    throw Error('Git LFS is not supported.')
  const text = bytes.toString('latin1')
  if (privateKey.test(text) || token.test(text) || assignment.test(text))
    throw Error('Possible secret in workspace.')
}

async function readBytes(file, size, before) {
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    unchanged(before, stamp(await fd.stat({ bigint: true })))
    const bytes = Buffer.alloc(size)
    for (let n = 0; n < size;) {
      const { bytesRead } = await fd.read(bytes, n, size - n)
      if (!bytesRead) throw Error('Workspace file truncated.')
      n += bytesRead
    }
    unchanged(before, stamp(await fd.stat({ bigint: true })))
    checkWorkspaceBytes(bytes)
    return bytes
  } finally { await fd.close() }
}

// Create subdirectories exclusively and never adopt an existing or replaced
// path inside the destination. The caller supplies a private parent directory.
function writer(dest, owner) {
  const dirs = new Map([[dest, owner]])
  async function prepare(dir) {
    if (!dirs.has(dir)) {
      await prepare(dirname(dir))
      await fs.mkdir(dir, { mode: 0o700 })
      dirs.set(dir, await stat(dir))
    } else if (!sameDirectory(dirs.get(dir), await stat(dir))) throw Error('Destination changed during export.')
  }
  return async (path, bytes, mode) => {
    const output = join(dest, path)
    await prepare(dirname(output))
    await fs.writeFile(output, bytes, { flag: 'wx', mode: mode & 0o777 })
  }
}

async function manifest(tree, write) {
  const files = []
  for (const { file, path, mode, size } of tree.files) {
    const bytes = await readBytes(file, size, tree.observed.get(file))
    if (write) await write(path, bytes, mode)
    files.push({ path, mode, size, sha256: digest(bytes) })
  }
  return { digest: digest(JSON.stringify(files)), files }
}

export async function manifestTree(dir) {
  const tree = await inventory(await directory(dir))
  const result = await manifest(tree)
  await tree.verify()
  return result
}

export async function captureInput(repo, dest, { untracked = [] } = {}) {
  if (!Array.isArray(untracked) || untracked.length > limits.files) throw Error('Invalid untracked file list.')
  for (const path of untracked) checkPath(path)
  untracked = [...untracked].sort()
  repo = await directory(repo)
  const first = await selection(repo, untracked)
  dest = join(await fs.realpath(dirname(resolve(dest))), basename(resolve(dest)))
  for (const root of [repo, await fs.realpath(first.gitDir)]) {
    if (dest === root || dest.startsWith(root + '/')) throw Error('Retain input outside the repository.')
  }
  const tree = await inventory(repo, first.paths, untracked)
  await fs.mkdir(dest, { mode: 0o700 }) // exclusive; never remove an existing destination
  const owner = await stat(dest)
  try {
    const result = await manifest(tree, writer(dest, owner))
    const last = await selection(repo, untracked)
    unchanged(first.head, last.head)
    unchanged(first.index, last.index)
    if (!sameDirectory(owner, await stat(dest))) throw Error('Destination changed during export.')
    unchanged(result.digest, (await manifestTree(dest)).digest)
    await tree.verify()
    return { baseCommit: first.baseCommit, ...result }
  } catch (e) {
    const current = await stat(dest).catch(() => null)
    if (sameDirectory(owner, current)) await fs.rm(dest, { recursive: true, force: true })
    throw e
  }
}
