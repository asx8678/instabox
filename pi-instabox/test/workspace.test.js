import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { captureInput, limits, manifestTree } from '../workspace.js'

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'piib-input-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function fixture(t, files = { main: 'original' }) {
  const root = temp(t), repo = join(root, 'repo'), dest = join(root, 'input')
  mkdirSync(repo)
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@invalid', ...args],
    { cwd: repo, env, encoding: 'utf8' }).trim()
  function write(path, bytes) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), bytes)
  }
  git('init', '-q')
  for (const [path, bytes] of Object.entries(files)) write(path, bytes)
  git('add', '.')
  git('commit', '-qm', 'base')
  return { root, repo, dest, git, write }
}

test('effective dirty bytes, deletes, executable bit and exact literal approval; no index refresh or hooks', async (t) => {
  const { repo, dest, git, write } = fixture(t, {
    'src/main': 'base', 'staged-delete': 'remove', 'unstaged-delete': 'remove', '.gitignore': '*.ignored\n',
  })
  const base = git('rev-parse', 'HEAD')
  const binary = Buffer.from([0, 1, 255, 0, 13, 10])
  write('src/main', 'staged')
  write('data', binary)
  git('add', '.')
  git('rm', '-q', 'staged-delete')
  write('staged-delete', 'not tracked anymore')
  unlinkSync(join(repo, 'unstaged-delete'))
  write('src/main', 'unstaged\r\n')
  chmodSync(join(repo, 'src/main'), 0o755)
  const untracked = ['extras/odd [name]*.txt', '--café']
  for (const file of [...untracked, 'extras/odd n.txt', 'other', 'skip.ignored', '.env']) write(file, file)
  write('.git/fail', '#!/bin/sh\ntouch .git/ran\nexit 1\n')
  chmodSync(join(repo, '.git/fail'), 0o755)
  git('config', 'core.fsmonitor', join(repo, '.git/fail'))
  const index = join(repo, '.git/index'), before = readFileSync(index), mtime = statSync(index).mtimeMs
  const { baseCommit, digest, files } = await captureInput(repo, dest, { untracked })
  assert.equal(baseCommit, base)
  assert.deepEqual(files.map((f) => f.path), ['--café', '.gitignore', 'data', untracked[0], 'src/main'])
  assert.deepEqual(files[2], {
    path: 'data', mode: 0o100644, size: binary.length, sha256: createHash('sha256').update(binary).digest('hex'),
  })
  assert.equal(files.at(-1).mode, 0o100755)
  assert.deepEqual(readFileSync(join(dest, 'data')), binary)
  assert.equal(readFileSync(join(dest, 'src/main'), 'utf8'), 'unstaged\r\n')
  assert.equal(digest, createHash('sha256').update(JSON.stringify(files)).digest('hex'))
  assert.deepEqual(await manifestTree(dest), { digest, files })
  assert.deepEqual(readFileSync(index), before)
  assert.equal(statSync(index).mtimeMs, mtime)
  assert.equal(existsSync(join(repo, '.git/ran')), false)
  write('src/main', 'later')
  assert.equal((await manifestTree(dest)).digest, digest)
  chmodSync(join(dest, 'src/main'), 0o644)
  assert.notEqual((await manifestTree(dest)).digest, digest)
})

test('untracked is a literal non-ignored file list, not paths to traverse or patterns', async (t) => {
  const { repo, dest, write } = fixture(t)
  write('.git/info/exclude', 'ignored\n')
  write('ignored', 'skip')
  write('dir/new', 'not approved by default')
  write('other', 'not approved either')
  for (const path of ['../x', './other', '/other', 'a\\b', 'dir//new', 'dir/', '.git/config', 'line\nbreak', '.env', null])
    await assert.rejects(captureInput(repo, dest, { untracked: [path] }), /Unsafe/)
  for (const untracked of [['ignored'], ['main'], ['dir'], ['dir/*'], ['missing'], ['other', 'other']])
    await assert.rejects(captureInput(repo, dest, { untracked }), /untracked/)
  const open = t.mock.method(fs, 'open')
  const { files } = await captureInput(repo, dest)
  assert.deepEqual(files.map((f) => f.path), ['main'])
  assert.deepEqual(open.mock.calls.map((c) => c.arguments[0]), [repo, dest].map((d) => join(realpathSync(d), 'main')))
})

test('never writes inside a checkout or replaces an existing destination', async (t) => {
  const { root, repo, dest } = fixture(t)
  const alias = join(root, 'alias')
  symlinkSync(repo, alias)
  for (const dir of [repo, alias, join(repo, '.git')]) {
    await assert.rejects(captureInput(repo, join(dir, 'copy')), /outside/)
    assert.equal(existsSync(join(dir, 'copy')), false)
  }
  mkdirSync(dest)
  writeFileSync(join(dest, 'keep'), 'prior')
  await assert.rejects(captureInput(repo, dest), { code: 'EEXIST' })
  assert.equal(readFileSync(join(dest, 'keep'), 'utf8'), 'prior')
})

test('cleanup cannot remove a replacement directory even if it contains the expected bytes', async (t) => {
  const { root, repo, dest } = fixture(t)
  const original = fs.writeFile
  t.mock.method(fs, 'writeFile', async (...args) => {
    await original(...args)
    renameSync(dest, join(root, 'moved'))
    mkdirSync(dest)
    writeFileSync(join(dest, 'main'), 'original')
  })
  await assert.rejects(captureInput(repo, dest), /Destination changed/)
  assert.equal(readFileSync(join(dest, 'main'), 'utf8'), 'original')
})

test('rejects link ancestors, hardlinks, FIFOs, sparse entries and gitlinks', async (t) => {
  const { root, repo, dest, git } = fixture(t, { 'src/main': 'ok' })
  const src = join(repo, 'src'), moved = join(root, 'moved')
  renameSync(src, moved)
  symlinkSync(moved, src)
  await assert.rejects(captureInput(repo, dest), /Link/)
  await assert.rejects(manifestTree(src), /plain/)
  unlinkSync(src)
  renameSync(moved, src)
  linkSync(join(src, 'main'), moved)
  await assert.rejects(captureInput(repo, dest), /regular/)
  unlinkSync(moved)
  execFileSync('mkfifo', [join(src, 'pipe')])
  await assert.rejects(manifestTree(src), /regular/)
  git('update-index', '--skip-worktree', 'src/main')
  await assert.rejects(captureInput(repo, dest), /sparse/)
  git('update-index', '--no-skip-worktree', 'src/main')
  git('update-index', '--add', '--cacheinfo', '160000,' + git('rev-parse', 'HEAD') + ',nested')
  await assert.rejects(captureInput(repo, dest), /submodule/)
})

test('no credential paths, local configuration, dependencies, LFS pointers or smudged LFS files', async (t) => {
  const dir = temp(t)
  for (const name of ['.git', '.env.dev', '.pi', '.npmrc', 'credentials.json', 'token.pem', 'node_modules', 'sessions']) {
    writeFileSync(join(dir, name), '')
    await assert.rejects(manifestTree(dir), /excluded/)
    unlinkSync(join(dir, name))
  }
  const { repo, dest, write } = fixture(t)
  for (const bytes of [
    'version https://git-lfs.github.com/spec/v1\n', '-----BEGIN OPENSSH PRIVATE KEY-----', 'SERVICE_API_KEY=fixture-value',
  ]) {
    write('main', bytes)
    await assert.rejects(captureInput(repo, dest), /LFS|secret/)
    assert.equal(existsSync(dest), false)
  }
  write('main', 'materialized')
  write('.gitattributes', '* filter=lfs\n')
  await assert.rejects(captureInput(repo, dest), /LFS/)
  unlinkSync(join(repo, '.gitattributes'))
  write('.git/info/attributes', 'main filter=lfs\n')
  await assert.rejects(captureInput(repo, dest), /LFS/)
})

test('case and normalization aliases cannot merge even on a case-insensitive checkout', async (t) => {
  const { repo, dest, git, write } = fixture(t, { 'café': 'data' })
  git('config', 'core.ignorecase', 'false')
  git('config', 'core.precomposeunicode', 'false')
  const blob = git('rev-parse', 'HEAD:café')
  for (const alias of ['CAFÉ', 'cafe\u0301']) {
    write(alias, 'data')
    git('update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + alias)
    await assert.rejects(captureInput(repo, dest), /Colliding|ambiguous/)
    git('reset', '-q', 'HEAD', '--', alias)
  }
})

test('preflights byte and file limits before reading content', async (t) => {
  const root = temp(t), first = join(root, '0')
  writeFileSync(first, '')
  truncateSync(first, limits.bytes + 1)
  const open = t.mock.method(fs, 'open')
  await assert.rejects(manifestTree(root), /limit/)
  truncateSync(first, 0)
  for (let i = 1; i <= limits.files; i++) writeFileSync(join(root, String(i)), '')
  await assert.rejects(manifestTree(root), /limit/)
  assert.equal(open.mock.callCount(), 0)
})

for (const change of ['source', 'index', 'output']) {
  test('rejects a changing ' + change + ' and removes only the incomplete copy', async (t) => {
    const { repo, dest, git, write } = fixture(t)
    const original = fs.writeFile
    t.mock.method(fs, 'writeFile', async (...args) => {
      await original(...args)
      if (change === 'source') write('main', 'mutation')
      if (change === 'index') git('rm', '-q', '--cached', 'main')
      if (change === 'output') writeFileSync(args[0], 'modified')
    })
    await assert.rejects(captureInput(repo, dest), /changed/)
    assert.equal(existsSync(dest), false)
    assert.equal(readFileSync(join(repo, 'main'), 'utf8'), change === 'source' ? 'mutation' : 'original')
  })
}
