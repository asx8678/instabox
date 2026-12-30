// Local Git is only queried for metadata. In particular, never refresh its
// index, ask for a diff, or run a checkout/clean/smudge filter.
import { execFile } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { digest } from './storage.js'
import { captureInput, checkWorkspacePath, limits, manifestTree } from './workspace.js'
import { approve, applyChanges, checkOwner, claim, directory, planChanges, readBounded, rollback } from './sync-transaction.js'
export { transactionState } from './sync-transaction.js'

const run = promisify(execFile)
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
async function git(cwd, args, input) {
  const { PATH, HOME, XDG_CONFIG_HOME } = process.env
  const task = run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'buffer', timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    env: { PATH, HOME, XDG_CONFIG_HOME, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
  })
  task.child.stdin.on('error', () => {})
  task.child.stdin.end(input)
  try {
    const { stdout, stderr } = await task
    if (!stderr.length) return utf8.decode(stdout)
  } catch (e) {
    if (args[0] === 'check-ignore' && e.code === 1 && !e.stderr.length && !e.stdout.length) return ''
  }
  throw Error('Cannot inspect local Git ' + args[0] + '.')
}

const stat = (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
async function identity(repo) {
  const info = await git(repo, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
    '--git-dir', '--git-path', 'index', 'HEAD^{commit}'])
  const [root, common, gitDir, index, baseCommit, end] = info.split('\n')
  if (root !== repo || end !== '' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) || index !== join(gitDir, 'index'))
    throw Error('Expected a local Git root and base commit.')
  if (stat(index + '.lock')) throw Error('Local Git index is busy.')
  const indexDigest = stat(index) ? digest(readBounded(index)) : digest('no Git index')
  const head = digest(readBounded(join(gitDir, 'HEAD')))
  return { baseCommit, indexDigest, head, common: directory(common), gitDir: directory(gitDir) }
}

function checkedOwned(paths) {
  if (!Array.isArray(paths) || paths.length > limits.files) throw Error('Invalid owned path list.')
  const seen = new Set()
  for (const path of paths) {
    checkWorkspacePath(path)
    const key = path.toUpperCase().toLowerCase().normalize()
    if (path !== path.normalize() || seen.has(key)) throw Error('Ambiguous owned path.')
    seen.add(key)
  }
  return [...paths]
}

async function extras(repo, owned) {
  if (!owned.length) return []
  const tracked = new Set((await git(repo, ['ls-files', '-z'])).split('\0').map(p => p.normalize()))
  // Do not use an owned path as a directory pathspec. A missing file is
  // a deletion; a non-file, ignore rule, or link is a blocker, not a deletion.
  return owned.filter(path => {
    if (tracked.has(path)) return false
    const target = join(repo, path)
    let file = repo
    for (const name of path.split('/')) {
      file = join(file, name)
      const s = stat(file)
      if (!s) return false
      if (!(file === target ? s.isFile() : s.isDirectory()) || realpathSync.native(file).normalize() !== file.normalize())
        throw Error('Blocked owned path: ' + path)
    }
    return true
  })
}

function unchanged(a, b) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw Error('Local checkout, Git index or input changed. Review again.')
}

export async function captureLocal(repo, dest, owned = []) {
  repo = directory(repo)
  owned = checkedOwned(owned)
  const first = await identity(repo)
  const untracked = await extras(repo, owned)
  const captured = await captureInput(repo, dest, { untracked })
  unchanged(untracked, await extras(repo, owned))
  unchanged(first, await identity(repo))
  unchanged(first.baseCommit, captured.baseCommit)
  return { ...captured, indexDigest: first.indexDigest, headDigest: digest(JSON.stringify(first)) }
}

async function checkIgnored(repo, changes) {
  const paths = changes.filter(c => !c.from).map(c => c.path)
  // check-ignore rejects Git's --literal-pathspecs. Its stdin accepts exact
  // paths; workspace path validation has already rejected ':' magic.
  if (paths.length && await git(repo, ['check-ignore', '-z', '--stdin'], paths.join('\0') + '\0'))
    throw Error('Cannot add ignored local files.')
}

async function frozen(before, after, expected, desired) {
  const old = await manifestTree(before), next = await manifestTree(after)
  unchanged(expected.digest, old.digest)
  unchanged(expected.files, old.files)
  unchanged(desired, next.digest)
  return [old, next]
}

function delta(old, next) {
  const a = new Map(old.files.map(f => [f.path, f])), b = new Map(next.files.map(f => [f.path, f]))
  const changes = []
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(path), to = b.get(path)
    if (from?.sha256 !== to?.sha256 || from.mode !== to.mode) changes.push({ path, from, to })
  }
  return changes
}

export async function applyLocal({ repo, before, after, expected, desired, owned = [], dir, confirm, context, signal }) {
  signal?.throwIfAborted()
  repo = directory(repo)
  before = directory(before)
  after = directory(after)
  owned = checkedOwned(owned)
  expected = structuredClone(expected)
  const initial = await identity(repo)
  if ([before, after].some(tree => tree === repo || tree.startsWith(repo + '/')))
    throw Error('Keep frozen trees outside the checkout.')
  dir = join(directory(dirname(resolve(dir))), basename(resolve(dir)))
  for (const root of [repo, initial.common, initial.gitDir, before, after]) {
    if (dir === root || dir.startsWith(root + '/')) throw Error('Keep transactions outside checkout, Git and frozen trees.')
  }
  unchanged(initial.baseCommit, expected.baseCommit)
  unchanged(initial.indexDigest, expected.indexDigest)
  unchanged(digest(JSON.stringify(initial)), expected.headDigest)
  const [old, next] = await frozen(before, after, expected, desired)
  const changes = delta(old, next)
  const plan = planChanges(repo, dir, changes, old.digest, desired)
  plan.git = initial // raw HEAD, commit, index, Git directory and common directory
  await checkIgnored(repo, changes)
  await approve(plan, false, confirm, context, signal)
  claim(plan, dir)
  async function verify(paths, hash) {
    checkOwner(plan, dir)
    const scratch = join(dir, 'check')
    const actual = await captureLocal(repo, scratch, paths)
    unchanged(initial, await identity(repo))
    unchanged(initial.indexDigest, actual.indexDigest)
    unchanged(initial.baseCommit, actual.baseCommit)
    unchanged(hash, actual.digest)
    checkOwner(plan, dir)
    await rm(scratch, { recursive: true })
  }
  await verify(owned, old.digest)
  await frozen(before, after, expected, desired)
  await checkIgnored(repo, changes)
  const retained = new Set([...owned, ...changes.filter(c => !c.from).map(c => c.path)])
  const postOwned = next.files.map(f => f.path).filter(p => retained.has(p))
  await applyChanges(plan, dir, after, signal, () => verify(postOwned, desired))
}

export async function undoLocal({ repo, dir, confirm, context, signal }) {
  signal?.throwIfAborted()
  repo = directory(repo)
  await rollback(repo, directory(dir), confirm, context, signal,
    async expected => unchanged(expected, await identity(repo)))
}
