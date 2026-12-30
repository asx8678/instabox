// Offline review of private, frozen trees. Git never runs in either tree or
// the destination; the only index, refs and object database are disposable.
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { digest } from './storage.js'
import { checkWorkspacePath, limits, manifestTree } from './workspace.js'

const run = promisify(execFile)
const maxPatch = 4 * limits.bytes
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

async function disposable(fn) {
  const cwd = await fs.mkdtemp(join(tmpdir(), 'piib-review-'))
  const env = {
    PATH: process.env.PATH, HOME: cwd, LC_ALL: 'C', GIT_DIR: join(cwd, '.git'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_ALLOC_LIMIT: String(maxPatch * 2),
  }
  async function git(args, input) {
    const task = run('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, env, encoding: 'buffer', timeout: 30000, killSignal: 'SIGKILL', maxBuffer: maxPatch,
    })
    task.child.stdin.on('error', () => {}) // Early exit is reported by execFile.
    task.child.stdin.end(input)
    try {
      const { stdout, stderr } = await task
      if (!stderr.length) return stdout
    } catch {}
    throw Error('Review Git ' + args[0] + ' failed.')
  }
  try {
    await git(['init', '--quiet', '--template=', '--object-format=sha1'])
    return await fn(git)
  } finally { await fs.rm(cwd, { recursive: true, force: true }) }
}

// Length-delimited blobs, not git add: neither ignore rules nor clean filters
// can substitute different bytes. Only fixed refs and quoted paths are syntax.
async function snapshot(git, dir, ref, expected) {
  const { digest: hash, files } = await manifestTree(dir)
  if (expected !== undefined && hash !== expected) throw Error('Retained input digest mismatch.')
  const chunks = [Buffer.from(`commit refs/heads/${ref}\ncommitter InstaBox <offline@example.invalid> 1 +0000\ndata 0\n\n`)]
  for (const { path, mode, size, sha256 } of files) {
    const bytes = await fs.readFile(join(dir, path), { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })
    if (bytes.length !== size || digest(bytes) !== sha256) throw Error('Review input changed.')
    chunks.push(Buffer.from(`M ${mode.toString(8)} inline ${JSON.stringify(path)}\ndata ${size}\n`), bytes, Buffer.from('\n'))
  }
  chunks.push(Buffer.from('\ndone\n'))
  await git(['fast-import', '--quiet', '--done'], Buffer.concat(chunks))
  return hash
}

export async function makePatch(inputDir, candidateDir) {
  return disposable(async (git) => {
    const inputDigest = await snapshot(git, inputDir, 'input')
    const candidateDigest = await snapshot(git, candidateDir, 'candidate')
    const patch = await git(['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', 'input', 'candidate', '--'])
    return { inputDigest, candidateDigest, patch, patchDigest: digest(patch) }
  })
}

// Reject the same exclusions before extraction as when capturing the input.
function checkPath(path, seen) {
  checkWorkspacePath(path)
  if (path !== path.normalize()) throw Error('Unsupported review path.')
  let prefix = ''
  for (const name of path.split('/')) {
    prefix += '/' + name
    const key = prefix.toUpperCase().toLowerCase().normalize()
    if (seen.has(key) && seen.get(key) !== prefix) throw Error('Colliding review paths.')
    seen.set(key, prefix)
  }
}

async function readIndex(git) {
  const tree = (await git(['write-tree'])).toString().trim()
  const rows = utf8.decode(await git(['ls-tree', '-rlz', tree])).split('\0').slice(0, -1)
  if (rows.length > limits.files) throw Error('Review file limit exceeded.')
  const seen = new Map()
  let total = 0
  const files = rows.map((row) => {
    const match = /^(100644|100755) blob ([0-9a-f]{40}) +(\d+)\t(.+)$/.exec(row)
    if (!match) throw Error('Unsupported review entry.')
    const [, mode, id, length, path] = match
    checkPath(path, seen)
    total += Number(length)
    if (total > limits.bytes) throw Error('Review byte limit exceeded.')
    return { path, id, mode: parseInt(mode, 8) & 0o777, size: Number(length) }
  })
  const blobs = await git(['cat-file', '--batch'], files.map((f) => f.id + '\n').join(''))
  let offset = 0
  for (const file of files) {
    const header = `${file.id} blob ${file.size}\n`
    if (blobs.toString('ascii', offset, offset + header.length) !== header) throw Error('Invalid review object.')
    offset += header.length
    file.bytes = blobs.subarray(offset, offset + file.size)
    offset += file.size
    if (blobs[offset++] !== 10) throw Error('Missing review bytes.')
  }
  return files
}

// Never check out an untrusted index. Preflight every entry before creating
// anything in the fresh review directory. A matching tree is not a verdict.
export async function reconstruct(inputDir, artifact, dest) {
  const { inputDigest, candidateDigest, patchDigest } = artifact
  if (![inputDigest, candidateDigest, patchDigest].every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) ||
      !Buffer.isBuffer(artifact.patch) || artifact.patch.length > maxPatch) throw Error('Invalid review artifact.')
  const patch = Buffer.from(artifact.patch)
  if (digest(patch) !== patchDigest) throw Error('Patch digest mismatch.')
  dest = join(await fs.realpath(dirname(resolve(dest))), basename(resolve(dest)))
  const input = await fs.realpath(inputDir)
  if (dest === input || dest.startsWith(input + '/')) throw Error('Review outside the retained input.')
  const files = await disposable(async (git) => {
    await snapshot(git, inputDir, 'input', inputDigest)
    await git(['read-tree', 'input'])
    if (patch.length) await git(['apply', '--cached', '--whitespace=nowarn'], patch)
    return readIndex(git)
  })
  await fs.mkdir(dest, { mode: 0o700 })
  const owner = await fs.lstat(dest)
  try {
    const dirs = new Set([dest])
    async function prepare(dir) {
      if (dirs.has(dir)) {
        if ((await fs.realpath(dir)).normalize() !== dir.normalize()) throw Error('Review directory changed.')
        return
      }
      await prepare(dirname(dir))
      await fs.mkdir(dir, { mode: 0o700 })
      dirs.add(dir)
    }
    for (const { path, bytes, mode } of files) {
      const output = join(dest, path)
      await prepare(dirname(output))
      await fs.writeFile(output, bytes, { flag: 'wx', mode })
    }
    const result = await manifestTree(dest)
    if (result.digest !== candidateDigest) throw Error('Candidate digest mismatch.')
    return result
  } catch (e) {
    const current = await fs.lstat(dest).catch(() => null)
    if (current?.dev === owner.dev && current.ino === owner.ino) await fs.rm(dest, { recursive: true, force: true })
    throw e
  }
}
