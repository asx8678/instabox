import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { digest } from '../storage.js'
import { packInput, unpackInput } from '../transfer.js'
import { limits, manifestTree } from '../workspace.js'

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'piib-transfer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'retained')
  mkdirSync(source)
  return { root, source, file: join(root, 'input.bin'), dest: join(root, 'dest') }
}

// Build hostile frames independently, including fresh outer and manifest hashes.
const row = (path, body = '', changes = {}) => ({
  path, mode: 0o100644, size: Buffer.byteLength(body), sha256: digest(body), ...changes,
})
function frame(files, body = '') {
  const table = Buffer.concat(files.map(f => {
    const fixed = Buffer.alloc(8)
    fixed.writeUInt16BE(Buffer.byteLength(f.path), 0)
    fixed.writeUInt16BE(f.mode, 2)
    fixed.writeUInt32BE(f.size, 4)
    return Buffer.concat([fixed, Buffer.from(f.sha256, 'hex'), Buffer.from(f.path)])
  }))
  const prefix = Buffer.alloc(8)
  prefix.write('PIB1')
  prefix.writeUInt32BE(table.length, 4)
  return Buffer.concat([prefix, table, Buffer.from(body)])
}
function stage(file, files, bytes = frame(files)) {
  writeFileSync(file, bytes)
  return { size: bytes.length, digest: digest(bytes), inputDigest: digest(JSON.stringify(files)) }
}

test('deterministic binary and executable round trip; capture metadata stays local', async t => {
  const { root, source, file, dest } = temp(t)
  const data = Buffer.alloc(280001, 0xff), name = 'src/--café [a]"'
  data.set([0, 128, 13, 10, 0])
  mkdirSync(join(source, 'src'))
  writeFileSync(join(source, name), data)
  chmodSync(join(source, name), 0o755)
  writeFileSync(join(source, '.gitignore'), '')
  writeFileSync(join(source, 'src/z'), 'last\n')
  const tree = await manifestTree(source)
  const archive = await packInput(source, { baseCommit: 'a'.repeat(40), ...tree }, file)
  const second = join(root, 'again')
  assert.deepEqual(await packInput(source, tree, second), archive)
  const bytes = readFileSync(file)
  assert.deepEqual(bytes, readFileSync(second))
  assert.deepEqual(bytes, frame(tree.files, Buffer.concat([data, Buffer.from('last\n')])))
  assert.deepEqual(archive, { size: bytes.length, digest: digest(bytes) })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const expected = { ...archive, inputDigest: tree.digest }
  assert.deepEqual(await unpackInput(file, expected, dest), tree)
  assert.deepEqual(await manifestTree(source), tree)
  assert.deepEqual(readFileSync(join(dest, name)), data)
  assert.equal(statSync(dest).mode & 0o777, 0o700)
  assert.ok(statSync(join(dest, name)).mode & 0o100)
  await assert.rejects(unpackInput(file, expected, dest), { code: 'EEXIST' })
  await assert.rejects(packInput(source, tree, file), { code: 'EEXIST' })
  assert.deepEqual(await manifestTree(dest), tree)
  assert.deepEqual(readFileSync(file), bytes)
})

test('empty trees have a single canonical, nonempty frame', async t => {
  const { source, file, dest } = temp(t)
  const tree = await manifestTree(source), archive = await packInput(source, tree, file)
  assert.equal(archive.size, 8)
  assert.deepEqual(await unpackInput(file, { ...archive, inputDigest: tree.digest }, dest), tree)
})

test('invalid claims, changed source and symlink/hardlink aliases fail closed', async t => {
  const { root, source, file } = temp(t)
  const path = join(source, 'a'), alias = join(root, 'alias')
  writeFileSync(path, 'data')
  const tree = await manifestTree(source)
  for (const change of [{ baseCommit: 'invalid' }, { digest: digest('other') }, { files: [] },
    { files: [{ ...tree.files[0], extra: true }] }])
    await assert.rejects(packInput(source, { ...tree, ...change }, file))
  symlinkSync(source, alias)
  for (const dir of [source, alias]) await assert.rejects(packInput(source, tree, join(dir, 'archive')))
  assert.equal(existsSync(join(source, 'archive')), false)
  await assert.rejects(packInput(alias, tree, file))
  writeFileSync(path, 'edit')
  await assert.rejects(packInput(source, tree, file))
  writeFileSync(path, 'data')
  const other = join(root, 'other')
  linkSync(path, other)
  await assert.rejects(packInput(source, tree, file))
  unlinkSync(path)
  symlinkSync(other, path)
  await assert.rejects(packInput(source, tree, file))
  assert.equal(readFileSync(other, 'utf8'), 'data')
  assert.equal(existsSync(file), false)
})

test('mutation after initial manifest validation cannot publish substituted bytes', async t => {
  const { source, file } = temp(t)
  const path = join(source, 'a'), open = fs.open
  writeFileSync(path, 'data')
  const tree = await manifestTree(source)
  t.mock.method(fs, 'open', async (...args) => {
    if (args[1] === 'wx') writeFileSync(path, 'edit')
    return open(...args)
  })
  await assert.rejects(packInput(source, tree, file))
  assert.equal(existsSync(file), false)
})

test('bad framing, collisions, limits, modes, paths and hashes fail before any extraction', async t => {
  const { root, file, dest } = temp(t)
  const mkdir = t.mock.method(fs, 'mkdir')
  const fail = (files, bytes, claims) => assert.rejects(unpackInput(file, { ...stage(file, files, bytes), ...claims }, dest))
  for (const path of ['../escape', 'a/../escape', '/absolute', 'a\\b', '.git/config', '.env', 'dir/.pi/x',
    'cache/x', 'secret.txt', 'cafe\u0301', 'a\u0000b', 'x'.repeat(1025)]) await fail([row(path)])
  for (const paths of [['a', 'a'], ['b', 'a'], ['a', 'a/b'], ['A/w', 'a/z'], ['a/b', 'a/C'], ['CAFÉ', 'café']])
    await fail(paths.map(p => row(p)))
  for (const mode of [0o120000, 0o100777, 0o104755, 0o160000]) await fail([row('a', '', { mode })])
  await fail(Array.from({ length: limits.files + 1 }, (_, i) => row(String(i).padStart(5, '0'))))
  await fail([row('a', '', { size: limits.bytes + 1 })])
  const files = [row('a', 'abc')], good = frame(files, 'abc')
  for (const change of [{ size: -1 }, { size: good.length + 1 }, { digest: 'bad' },
    { digest: digest('other') }, { inputDigest: digest('other') }]) await fail(files, good, change)
  for (const bytes of [frame(files, 'abd'), frame(files, 'ab'), frame(files, 'abcd')]) await fail(files, bytes)
  for (const i of [0, 4, 7, 8, 48]) {
    const bad = Buffer.from(good)
    bad[i] = 0xff
    await fail(files, bad)
  }
  const expected = stage(file, files, good)
  truncateSync(file, 36 * 1024 * 1024)
  await assert.rejects(unpackInput(file, { ...expected, size: statSync(file).size }, dest))
  assert.equal(mkdir.mock.callCount(), 0)
  assert.equal(existsSync(join(root, 'escape')), false)
})

test('untrusted files and output aliases are never followed; content policy is rechecked', async t => {
  const { root, file, source, dest } = temp(t)
  const alias = join(root, 'link'), expected = stage(file, [row('a')])
  symlinkSync(file, alias)
  await assert.rejects(unpackInput(alias, expected, dest))
  unlinkSync(alias)
  linkSync(file, alias)
  await assert.rejects(unpackInput(file, expected, dest))
  unlinkSync(alias)
  symlinkSync(source, alias)
  for (const path of [alias, join(alias, 'nested')]) await assert.rejects(unpackInput(file, expected, path))
  assert.deepEqual(await fs.readdir(source), [])
  for (const body of ['version https://git-lfs.github.com/spec/v1\n', 'SERVICE_API_KEY=fixture-value']) {
    const files = [row('a', body)]
    await assert.rejects(unpackInput(file, stage(file, files, frame(files, body)), dest), /LFS|secret/)
    assert.equal(existsSync(dest), false)
  }
})

test('a replaced destination cannot redirect the next write or be removed on failure', async t => {
  const { root, file, dest } = temp(t)
  const open = fs.open, expected = stage(file, [row('a'), row('b')])
  t.mock.method(fs, 'open', async (...args) => {
    const fd = await open(...args)
    if (args[1] === 'wx') {
      renameSync(dest, join(root, 'moved'))
      mkdirSync(dest)
      writeFileSync(join(dest, 'keep'), 'untouched')
    }
    return fd
  })
  await assert.rejects(unpackInput(file, expected, dest))
  assert.deepEqual(await fs.readdir(dest), ['keep'])
})
