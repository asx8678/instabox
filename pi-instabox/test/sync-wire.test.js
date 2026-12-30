import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { digest } from '../storage.js'
import { materialize } from '../remote/sync-wire.mjs'
import { command, prefix, remoteDir, suffix, syncWire } from '../sync-wire.js'
import { manifestTree } from '../workspace.js'
import { runSyncFixture } from './fixtures/sync-wire.mjs'

const id = 'm_wire'
async function setup(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'wire-'))
  t.after(() => fs.rm(root, { force: true, recursive: true }))
  const base = join(root, 'base'), dest = join(root, 'dest'), home = join(root, 'vm')
  await fs.mkdir(home)
  await fs.mkdir(base)
  const gen = randomUUID(), remote = join(home, 'piib-sync', gen)
  const traffic = []
  let guarded = false
  const hooks = {}
  const check = async () => { assert(!guarded); guarded = true }
  async function run(args, options) {
    assert(guarded)
    guarded = false
    const [header, data] = options.input.slice(prefix.length, -suffix.length).split('.')
    const request = JSON.parse(Buffer.from(header, 'base64'))
    const { op } = request
    await hooks.before?.(request)
    const out = await runSyncFixture(args, options, home)
    assert(Buffer.byteLength(JSON.stringify(out)) < 4 * 1024 * 1024)
    const result = JSON.parse(out.stdout)
    traffic.push({ op, up: Buffer.from(data, 'base64'), down: Buffer.from(result.data ?? '', 'base64') })
    await hooks.after?.(request, result, out)
    return { ...out, stdout: JSON.stringify(result) }
  }
  const wire = syncWire({ id, check, run })
  async function initial() {
    const { digest } = await manifestTree(base)
    await wire.push({ previous: null, next: gen, source: base, digest })
    return { id: gen, digest }
  }
  return { root, base, dest, home, gen, remote, traffic, hooks, wire, initial }
}

test('a quiet empty directory must not spend the one watch before a nested file is saved', { timeout: 20_000 }, async t => {
  const { base, remote, wire, initial, traffic } = await setup(t)
  await fs.writeFile(join(base, 'original'), 'base')
  const previous = await initial()
  // No start-up race: even a late guest must inventory the final file.
  async function edit() {
    await delay(700)
    const nested = join(remote, 'generated')
    await fs.mkdir(nested)
    await delay(3900) // cross the three-second quiet threshold with no new file bytes
    await fs.writeFile(join(nested, 'result.txt'), 'actual edit')
  }
  const [returned] = await Promise.all([wire.changed(previous), edit()])
  assert.equal(returned, true)
  assert.equal(traffic.filter(e => e.op === 'watch').length, 1)
})

test('real stdin exec transfers only missing binary blobs and preserves old generations', async t => {
  const { root, base, home, gen, remote, traffic, wire, initial } = await setup(t)
  assert.equal(remoteDir(gen), '/data/home/piib-sync/' + gen)
  const name = 'café files', script = '$(do not run) 🎯.js'
  await fs.mkdir(join(base, name))
  await fs.writeFile(join(base, name, script), 'throw Error()')
  await fs.writeFile(join(base, 'gone'), 'delete me')
  await fs.writeFile(join(base, 'binary'), Buffer.from([1, 0, 255]))
  const previous = await initial()
  assert.equal((await manifestTree(remote)).digest, previous.digest)
  const source = join(root, 'updated'), next = randomUUID(), bytes = Buffer.from([0, 128, 3, 255])
  await fs.cp(base, source, { recursive: true })
  await fs.unlink(join(source, 'gone'))
  await fs.chmod(join(source, name, script), 0o755)
  await fs.rename(join(source, 'binary'), join(source, 'renamed'))
  await fs.writeFile(join(source, 'new'), bytes)
  const tree = await manifestTree(source)
  const result = await wire.push({ previous, next, source, digest: tree.digest })
  assert.deepEqual(result, { digest: tree.digest, transferredBytes: bytes.length })
  assert.deepEqual(traffic.filter(x => x.op === 'push').at(-1).up, bytes)
  assert.deepEqual(await manifestTree(join(home, 'piib-sync', next)), tree)
  assert.equal((await manifestTree(remote)).digest, previous.digest)
  await assert.rejects(wire.push({ previous, next, source, digest: tree.digest }))
  assert.deepEqual(await manifestTree(join(home, 'piib-sync', next)), tree)
})

test('pull always builds a full independent tree; larger-than-CLI edits are paginated', async t => {
  const { root, base, dest, remote, traffic, wire, initial } = await setup(t)
  const unchanged = Buffer.alloc(4 * 1024 * 1024 + 1, 0x81)
  await fs.writeFile(join(base, 'same'), unchanged)
  await fs.writeFile(join(base, 'delete'), 'gone')
  const previous = await initial()
  assert.deepEqual(await wire.pull({ previous, base, dest }), { ...await manifestTree(base), transferredBytes: 0 })
  assert.deepEqual(await manifestTree(dest), await manifestTree(base))
  assert(!traffic.some(x => x.op === 'read'))
  await fs.chmod(join(remote, 'same'), 0o755)
  await fs.unlink(join(remote, 'delete'))
  await fs.writeFile(join(remote, 'zero'), '')
  const changed = Buffer.alloc(5 * 1024 * 1024 + 1, 0xff)
  await fs.writeFile(join(remote, 'a\u0301 file'), changed)
  const target = join(root, 'edited'), tree = await manifestTree(remote)
  const result = await wire.pull({ previous, base, dest: target })
  assert.deepEqual(result, { ...tree, transferredBytes: changed.length })
  assert.deepEqual(await manifestTree(target), tree)
  const reads = traffic.filter(x => x.op === 'read')
  assert(reads.length > 1)
  assert.deepEqual(Buffer.concat(reads.map(x => x.down)), changed)
  await assert.rejects(wire.pull({ previous, base, dest }))
  assert.deepEqual(await manifestTree(dest), await manifestTree(base))
})

test('mutations before push, during push and after remote read fail closed', async t => {
  const { base, dest, remote, hooks, wire, initial } = await setup(t)
  const previous = await initial(), file = join(remote, 'concurrent')
  const push = () => wire.push({ previous, next: randomUUID(), source: base, digest: previous.digest })
  await fs.writeFile(file, 'edit')
  await assert.rejects(push())
  await fs.unlink(file)
  hooks.after = async ({ op }) => { if (op === 'push') await fs.writeFile(file, 'second') }
  await assert.rejects(push())
  assert.equal(await fs.readFile(file, 'utf8'), 'second')
  hooks.after = async ({ op }) => { if (op === 'read') await fs.writeFile(file, 'third') }
  await assert.rejects(wire.pull({ previous, base, dest }))
  assert.equal(await fs.readFile(file, 'utf8'), 'third')
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' })
})

test('reject unsafe remote data, misbound receipts, altered bytes and invented paths', async t => {
  const { root, base, dest, remote, hooks, wire, initial } = await setup(t)
  const previous = await initial(), pull = () => wire.pull({ previous, base, dest })
  const file = join(remote, 'new')
  await fs.symlink(base, file)
  await assert.rejects(pull())
  await fs.unlink(file)
  await fs.mkdir(join(remote, '.git'))
  await assert.rejects(pull())
  await fs.rmdir(join(remote, '.git'))
  await fs.writeFile(file, 'hello')
  hooks.after = (_, result) => { result.request = '0'.repeat(64) }
  await assert.rejects(pull())
  hooks.after = (_, result, out) => { out.truncated = true }
  await assert.rejects(pull())
  hooks.after = ({ op }, result) => { if (op === 'read') result.data = Buffer.from('jello').toString('base64') }
  await assert.rejects(pull())
  hooks.after = ({ op }, result) => {
    if (op === 'manifest') Object.assign(result, { data: 'W10=', total: 2, digest: digest('[]') })
  }
  await assert.rejects(pull()) // invented deletion disagrees with the final remote scan
  hooks.after = ({ op }, result) => {
    if (op !== 'manifest') return
    const files = JSON.parse(Buffer.from(result.data, 'base64'))
    files[0].path = '../escape'
    const text = JSON.stringify(files)
    Object.assign(result, { data: Buffer.from(text).toString('base64'), digest: digest(text), total: Buffer.byteLength(text) })
  }
  await assert.rejects(pull(), /workspace path/)
  await assert.rejects(fs.stat(join(root, 'escape')), { code: 'ENOENT' })
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' })
})

test('deduplication cannot bypass the byte limit with inconsistent declared sizes', async t => {
  const { dest } = await setup(t)
  const bytes = Buffer.from('payload'), sha256 = digest(bytes)
  const files = [{ path: 'a', mode: 0o100644, size: bytes.length, sha256 },
    { path: 'b', mode: 0o100644, size: 0, sha256 }]
  await assert.rejects(materialize(dest, files, digest(JSON.stringify(files)), null, bytes))
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' })
})

test('preflight aborts without invoking exec on cancellation or an invalid retained tree', async t => {
  const { base, dest, gen } = await setup(t)
  const previous = { id: gen, digest: (await manifestTree(base)).digest }
  const controller = new AbortController()
  let calls = 0
  const wire = syncWire({ id, run: () => { calls++ }, signal: controller.signal,
    check: async () => { controller.abort() } })
  await fs.writeFile(join(base, 'unexpected'), 'edit')
  await assert.rejects(wire.pull({ previous, base, dest }))
  assert(!controller.signal.aborted)
  await fs.unlink(join(base, 'unexpected'))
  await assert.rejects(wire.pull({ previous, base, dest }), { name: 'AbortError' })
  assert.equal(calls, 0)
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' })
})

test('reject invalid identities, unrelated programs, expired authority and linked sync root', async t => {
  const { root, base, home, gen, initial } = await setup(t)
  assert.throws(() => remoteDir('../bad'))
  assert.throws(() => command('m_x;echo'))
  await assert.rejects(runSyncFixture(command(id), { input: 'process.exit(0)' }, home))
  await assert.rejects(runSyncFixture(command(id), { input: prefix + "').then(()=>{});('" + suffix }, home))
  let count = 0
  const wire = syncWire({ id, check: async () => { throw Error('expired') }, run: () => { count++ } })
  await assert.rejects(wire.push({ previous: null, next: gen, source: base, digest: (await manifestTree(base)).digest }), /expired/)
  assert.equal(count, 0)
  await fs.symlink(root, join(home, 'piib-sync'))
  await assert.rejects(initial())
  await assert.rejects(fs.stat(join(root, gen)), { code: 'ENOENT' })
})
