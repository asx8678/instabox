import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { makePatch, reconstruct } from '../review.js'
import { digest } from '../storage.js'
import { limits, manifestTree } from '../workspace.js'

function trees(t) {
  const root = mkdtempSync(join(tmpdir(), 'piib-trees-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = join(root, 'input'), candidate = join(root, 'candidate'), dest = join(root, 'review')
  mkdirSync(input)
  mkdirSync(candidate)
  return { root, input, candidate, dest }
}

function put(dir, name, bytes, mode = 0o644) {
  const path = join(dir, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  chmodSync(path, mode)
}

test('deterministic byte, binary, add, delete and mode round trip without ambient Git state', async (t) => {
  const { root, input, candidate, dest } = trees(t)
  const index = join(root, 'ambient'), config = join(root, 'config')
  writeFileSync(index, 'not an index')
  writeFileSync(config, '[core]\n autocrlf = true\n[diff]\n external = nonexistent\n')
  const env = { GIT_INDEX_FILE: index, GIT_DIR: input, GIT_WORK_TREE: candidate, GIT_CONFIG_GLOBAL: config }
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key]
    t.after(() => { if (prior == null) delete process.env[key]; else process.env[key] = prior })
    process.env[key] = value
  }
  for (const dir of [input, candidate]) {
    put(dir, '.gitignore', '*.bin\n')
    put(dir, 'run', 'script', dir === input ? 0o644 : 0o755)
  }
  put(input, 'old', 'removed\n')
  put(input, 'a.bin', Buffer.from([0, 1]))
  put(input, 'text', 'old\r\n')
  put(candidate, 'a.bin', Buffer.from([0, 255, 13, 10]))
  put(candidate, 'text', 'new  \r\nlast')
  put(candidate, 'sub/--café "file".bin', Buffer.from([0, 3, 255]))
  put(candidate, 'empty', '')
  const before = await manifestTree(input), expected = await manifestTree(candidate)
  const artifact = await makePatch(input, candidate)
  assert.deepEqual(await makePatch(input, candidate), artifact)
  assert.equal(artifact.inputDigest, before.digest)
  assert.equal(artifact.candidateDigest, expected.digest)
  assert.equal(digest(artifact.patch), artifact.patchDigest)
  assert.match(artifact.patch.toString(), /GIT binary patch/)
  assert.match(artifact.patch.toString(), /old mode 100644\nnew mode 100755/)
  const review = await reconstruct(input, artifact, dest)
  assert.deepEqual(review, expected)
  assert.deepEqual(await manifestTree(dest), expected)
  assert.deepEqual(await manifestTree(input), before)
  assert.equal(readFileSync(index, 'utf8'), 'not an index')
  assert.equal(review.verified, undefined)
})

test('empty trees, unchanged input and deletion to empty', async (t) => {
  const { root, input, candidate } = trees(t)
  for (const name of ['empty', 'same', 'removed']) {
    if (name === 'same') for (const dir of [input, candidate]) put(dir, 'item', 'keep')
    if (name === 'removed') rmSync(join(candidate, 'item'))
    const artifact = await makePatch(input, candidate)
    assert.equal(artifact.patch.length === 0, name !== 'removed')
    assert.deepEqual(await reconstruct(input, artifact, join(root, name)), await manifestTree(candidate))
  }
})

test('all three digests are mandatory, including when the patch itself hashes correctly', async (t) => {
  const { input, candidate, dest } = trees(t)
  put(candidate, 'new', 'change')
  const artifact = await makePatch(input, candidate)
  for (const key of ['inputDigest', 'candidateDigest', 'patchDigest']) {
    for (const value of [undefined, '0'.repeat(64)]) {
      await assert.rejects(reconstruct(input, { ...artifact, [key]: value }, dest), /digest|artifact/)
      assert.equal(existsSync(dest), false)
    }
  }
  const patch = Buffer.alloc(0)
  await assert.rejects(reconstruct(input, { ...artifact, patch }, dest), /Patch digest/)
  await assert.rejects(reconstruct(input, { ...artifact, patch, patchDigest: digest(patch) }, dest), /Candidate digest/)
  put(input, 'changed', 'tampered')
  await assert.rejects(reconstruct(input, artifact, dest), /input digest/)
  assert.equal(existsSync(dest), false)
})

test('requires an exclusive destination outside the input and rejects attributes and links', async (t) => {
  const { root, input, candidate, dest } = trees(t)
  put(candidate, 'name', 'new')
  const artifact = await makePatch(input, candidate)
  const alias = join(root, 'alias')
  symlinkSync(input, alias)
  await assert.rejects(reconstruct(input, artifact, join(alias, 'copy')), /outside/)
  await assert.rejects(reconstruct(input, artifact, alias), { code: 'EEXIST' })
  put(dest, 'name', 'prior')
  await assert.rejects(reconstruct(input, artifact, dest), { code: 'EEXIST' })
  assert.equal(readFileSync(join(dest, 'name'), 'utf8'), 'prior')
  put(candidate, '.gitattributes', '* text eol=crlf\n')
  await assert.rejects(makePatch(input, candidate), /excluded/)
  rmSync(join(candidate, '.gitattributes'))
  symlinkSync(candidate, join(input, 'link'))
  await assert.rejects(makePatch(input, candidate), /Link/)
})

test('does not follow a replaced output directory', async (t) => {
  const { root, input, candidate, dest } = trees(t)
  put(candidate, 'sub/a', 'a')
  put(candidate, 'sub/b', 'b')
  const artifact = await makePatch(input, candidate)
  const write = fs.writeFile
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    await write(file, ...args)
    await fs.rename(dirname(file), join(root, 'moved'))
    symlinkSync(root, dirname(file))
  })
  await assert.rejects(reconstruct(input, artifact, dest), /changed/)
  assert.equal(existsSync(join(root, 'b')), false)
  assert.equal(existsSync(dest), false)
})

function add(path, mode = '100644') {
  return `diff --git a/${path} b/${path}\nnew file mode ${mode}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+item\n`
}

test('preflights an untrusted index before writing even a valid first file', async (t) => {
  const { root, input, candidate, dest } = trees(t)
  const artifact = await makePatch(input, candidate)
  const write = t.mock.method(fs, 'writeFile')
  for (const invalid of [
    add('../escape'), add('.git/config'), add('.gitattributes'), add('dir/../escape'), add('win:path'),
    add('link', '120000'), add('Dir/one') + add('dir/two'), add('node_modules/pkg'), add('credentials.json'),
    Array.from({ length: limits.files }, (_, i) => add('item' + i)).join(''),
  ]) {
    const patch = Buffer.from(add('first') + invalid)
    await assert.rejects(reconstruct(input, { ...artifact, patch, patchDigest: digest(patch) }, dest),
      /Git|Unsafe|Unsupported|Colliding|limit/)
    assert.equal(existsSync(dest), false)
  }
  assert.equal(existsSync(join(root, 'escape')), false)
  assert.equal(write.mock.callCount(), 0)
})

test('expanded byte cap counts repeated, compressed blobs before extraction', async (t) => {
  const { input, candidate, dest } = trees(t)
  const size = 1024 * 1024
  put(candidate, 'item', Buffer.alloc(size))
  const artifact = await makePatch(input, candidate)
  const patch = Buffer.from(Array.from({ length: Math.floor(limits.bytes / size) + 1 },
    (_, i) => artifact.patch.toString().replaceAll('/item', '/item' + i)).join(''))
  const write = t.mock.method(fs, 'writeFile')
  await assert.rejects(reconstruct(input, { ...artifact, patch, patchDigest: digest(patch) }, dest), /byte limit/)
  assert.equal(write.mock.callCount(), 0)
  assert.equal(existsSync(dest), false)
})
