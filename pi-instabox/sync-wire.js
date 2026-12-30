import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { digest } from './storage.js'
import { validateManifest } from './transfer.js'
import { generation, hash, materialize, maxManifest, missing, pageSize, payload, plain,
  requireSync, scan } from './remote/sync-wire.mjs'

export const remoteDir = id => '/data/home/piib-sync/' + generation(id)

// Link only package-owned modules. No disk imports on the VM; the sole
// variable part of the stdin program is a pair of base64 strings.
const source = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const moduleUrl = text => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64')
const storage = moduleUrl(source('storage.js'))
const workspace = moduleUrl(source('workspace.js').replace('./storage.js', storage))
const transfer = moduleUrl(source('transfer.js').replace('./workspace.js', workspace).replace('./storage.js', storage))
export const prefix = source('remote/sync-wire.mjs').replace('../storage.js', storage)
  .replace('../workspace.js', workspace).replace('../transfer.js', transfer) + "\nawait serve(process.env.HOME, '"
export const suffix = "').catch(() => { process.exitCode = 1 })\n"
export function command(id, watch = false) {
  requireSync(typeof id === 'string' && /^m_[a-zA-Z0-9_-]{1,120}$/.test(id))
  return ['exec', id, '--stdin', '--json', '--timeout', watch ? '330' : '60', '--', '/usr/bin/env', '-i', 'HOME=/data/home',
    'PATH=/usr/bin:/bin', '/data/home/.local/share/pi-instabox/node_modules/node-linux-x64/bin/node',
    '--input-type=module', '-']
}

function reference(value) {
  requireSync(hash(value?.digest))
  return { id: generation(value.id), digest: value.digest }
}
const hashes = files => files.map(f => f.sha256)

export function syncWire({ run, id, signal, check }) {
  command(id)
  requireSync(typeof check === 'function' && typeof run === 'function')
  async function exec(request, bytes) {
    signal?.throwIfAborted()
    const header = Buffer.from(JSON.stringify({ nonce: randomUUID(), ...request })).toString('base64')
    const packet = header + '.' + (bytes?.toString('base64') ?? '')
    requireSync(await check() !== false)
    signal?.throwIfAborted()
    const watch = request.op === 'watch'
    const out = await run(command(id, watch), { input: prefix + packet + suffix, signal, timeout: watch ? 345_000 : 75_000 })
    signal?.throwIfAborted()
    requireSync(out?.exitCode === 0 && out.timedOut === false && out.truncated === false && out.stderr === '' &&
      !('error' in out) && out.ok !== false && [undefined, '', null].includes(out.signal) &&
      [undefined, false].includes(out.invalidUtf8) && [undefined, false].includes(out.oomKilled) &&
      [undefined, id].includes(out.machineId) && typeof out.stdout === 'string' && Buffer.byteLength(out.stdout) < 4 * 1024 * 1024)
    let result
    try { result = JSON.parse(out.stdout) } catch { throw Error('Invalid sync response.') }
    const fields = request.op === 'push' ? ['transferredBytes'] : ['verify', 'watch'].includes(request.op) ? [] : ['total', 'data']
    requireSync(result?.request === digest(packet) && hash(result.digest) &&
      (request.expected === undefined || request.expected === result.digest) &&
      Object.keys(result).length === fields.length + 2 && fields.every(k => Object.hasOwn(result, k)))
    return result
  }

  // Pin every subsequent page (and the final verification) to the first
  // inventory, including when no blobs need to cross the wire.
  async function download(request, size) {
    let expected = request.expected, buffer
    for (let offset = 0; !buffer || offset < buffer.length; offset += pageSize) {
      const part = await exec({ ...request, offset, expected })
      expected ??= part.digest
      requireSync(Number.isSafeInteger(part.total) && part.total > 0 && typeof part.data === 'string' &&
        (size === undefined ? part.total <= maxManifest : part.total === size))
      buffer ??= Buffer.alloc(part.total)
      const bytes = Buffer.from(part.data, 'base64')
      requireSync(buffer.length === part.total && bytes.length === Math.min(pageSize, part.total - offset) &&
        bytes.toString('base64') === part.data)
      bytes.copy(buffer, offset)
    }
    return { bytes: buffer, digest: expected }
  }
  async function manifest(id, expected) {
    const result = await download({ op: 'manifest', id, expected })
    requireSync(digest(result.bytes) === result.digest)
    let files
    try { files = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes)) }
    catch { throw Error('Invalid sync manifest.') }
    validateManifest(files, result.digest)
    return { files, digest: result.digest }
  }
  return {
    async changed(previous) {
      const { id, digest } = reference(previous)
      const result = await exec({ op: 'watch', id, baseline: digest })
      return result.digest !== digest
    },
    async push({ previous, next, source, digest }) {
      signal?.throwIfAborted()
      generation(next)
      requireSync(hash(digest) && next !== previous?.id)
      const prior = previous === null ? null : reference(previous)
      const tree = await scan(source, digest)
      const known = prior ? hashes((await manifest(prior.id, prior.digest)).files) : []
      const bytes = await payload(tree, missing(tree.files, known))
      const result = await exec({ op: 'push', id: next, previous: prior, files: tree.files, expected: digest }, bytes)
      requireSync(result.transferredBytes === bytes.length)
      await scan(source, digest)
      await exec({ op: 'verify', id: next, expected: digest })
      if (prior) await exec({ op: 'verify', id: prior.id, expected: prior.digest })
      return { digest, transferredBytes: bytes.length }
    },
    async pull({ previous, base, dest }) {
      signal?.throwIfAborted()
      const prior = reference(previous)
      requireSync(dest === resolve(dest))
      const target = join(await plain(dirname(dest)), basename(dest))
      const root = await plain(base)
      requireSync(target !== root && !target.startsWith(root + '/'))
      const existing = await lstat(target).catch(e => { if (e.code !== 'ENOENT') throw e })
      requireSync(!existing)
      const retained = await scan(base, prior.digest)
      const tree = await manifest(prior.id)
      const have = hashes(retained.files)
      const size = missing(tree.files, have).reduce((total, f) => total + f.size, 0)
      const bytes = size ? (await download({ op: 'read', id: prior.id, expected: tree.digest, have }, size)).bytes : Buffer.alloc(0)
      await exec({ op: 'verify', id: prior.id, expected: tree.digest })
      await scan(base, prior.digest)
      signal?.throwIfAborted()
      await materialize(dest, tree.files, tree.digest, retained, bytes)
      signal?.throwIfAborted()
      return { ...tree, transferredBytes: size }
    },
  }
}
