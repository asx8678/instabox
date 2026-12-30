import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { exportReview, prepareReview, resolveReview, reviewInfo } from '../sync-review.js'
import { limits, manifestTree } from '../workspace.js'

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'piib-review spaces-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = { root, dest: join(root, 'output') }
  for (const name of ['dir', 'base', 'local', 'remote']) {
    paths[name] = join(root, name)
    mkdirSync(paths[name], { mode: 0o700 })
  }
  return paths
}

function put(root, path, bytes, mode = 0o644) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  chmodSync(file, mode)
}

const text = (root, path) => readFileSync(join(root, path), 'utf8')
const mode = (root, path) => statSync(join(root, path)).mode & 0o777

// Inspect only our known fresh fixture's admin directory, never run Git in
// the returned worktree or use a returned .git pointer as an argument.
function inspect(dir, ...args) {
  return execFileSync('/usr/bin/git', args, { cwd: dir, env: {
    PATH: '/usr/bin:/bin', HOME: dir, GIT_DIR: join(dir, 'repository/worktrees/worktree'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  } })
}

test('detached local index, identical edits, modes, non-overlap, additions and deletions with hostile Git env', async t => {
  const f = fixture(t), { root, dir, base, local, remote, dest } = f
  const index = join(root, 'sentinel'), config = join(root, 'config')
  put(root, 'sentinel', 'never touched')
  put(root, 'git', '#!/bin/sh\nexit 99\n', 0o755)
  put(root, 'attributes', '* filter=bad\n')
  put(root, 'config', `[core]\nautocrlf = true\nattributesFile = ${root}/attributes\n[filter "bad"]\nrequired = true\nsmudge = false\nclean = false\n`)
  const env = {
    PATH: root, GIT_DIR: base, GIT_INDEX_FILE: index, GIT_WORK_TREE: remote, GIT_COMMON_DIR: local,
    GIT_EXEC_PATH: root, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'invalid',
  }
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key]
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior })
    process.env[key] = value
  }
  const odd = 'sub/--café "file".bin', blob = Buffer.from([0, 13, 10, 255])
  for (const tree of [base, local, remote]) {
    put(tree, '.gitignore', '*.bin\n')
    put(tree, odd, tree === remote ? Buffer.from([0, 1]) : blob, 0o755)
    put(tree, 'run', 'go\n', tree === remote ? 0o755 : 0o644)
    put(tree, 'both', tree === base ? 'old' : 'same')
    put(tree, 'lines', `${tree === local ? 'L' : 'one'}\r\nmid\r\n${tree === remote ? 'R' : 'three'}`)
    if (tree !== remote) put(tree, 'deleted', 'delete')
    if (tree !== local) put(tree, 'local deletion', 'removed by us')
  }
  put(local, 'only ours', 'local only')
  put(remote, '--new', '')
  const before = await Promise.all([base, local, remote].map(manifestTree))
  const result = await prepareReview(f), { worktree } = result
  assert.deepEqual(await reviewInfo(dir), result)
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.changed, ['--new', 'both', 'deleted', 'lines', 'run', odd])
  assert.match(text(worktree, '.git'), /^gitdir: /)
  assert.match(text(dir, 'repository/worktrees/worktree/HEAD'), /^[0-9a-f]{40}\n$/)
  assert.deepEqual(inspect(dir, 'show', 'HEAD:' + odd), blob)
  assert.deepEqual(inspect(dir, 'show', ':' + odd), blob)
  assert.equal(inspect(dir, 'show', ':lines').toString(), 'L\r\nmid\r\nthree')
  assert.equal(inspect(dir, 'show', ':only ours').toString(), 'local only')
  assert.match(inspect(dir, 'ls-files', '-s', '-z', '--', odd).toString(), /^100755 /)
  assert.equal(text(root, 'sentinel'), 'never touched')
  assert.deepEqual(await exportReview(dir, dest), await manifestTree(dest))
  assert.equal(text(dest, 'lines'), 'L\r\nmid\r\nR')
  assert.equal(text(dest, 'only ours'), 'local only')
  assert.equal(text(dest, 'both'), 'same')
  assert.equal(text(dest, '--new'), '')
  assert.equal(mode(dest, 'run'), 0o755)
  assert.equal(mode(dest, odd), 0o755)
  assert.deepEqual(readFileSync(join(dest, odd)), Buffer.from([0, 1]))
  for (const path of ['deleted', 'local deletion', '.git']) assert.equal(existsSync(join(dest, path)), false)
  assert.deepEqual(await Promise.all([base, local, remote].map(manifestTree)), before)
  await assert.rejects(exportReview(dir, dest), { code: 'EEXIST' })
})

test('stable conflict choices pin binary, add/add, mode, modify/delete and manual overlaps', async t => {
  const f = fixture(t), { base, local, remote, dir, dest } = f
  for (const [tree, side] of [[base, 'base'], [local, 'local'], [remote, 'remote']]) {
    put(tree, 'binary', Buffer.from('\0' + side))
    put(tree, 'mode', side, tree === local ? 0o755 : 0o644)
    put(tree, 'sub/text', side + '\n')
    if (tree !== base) put(tree, 'add', side)
    if (tree !== local) put(tree, 'delete here', side)
    if (tree !== remote) put(tree, 'delete there', side)
  }
  const { worktree, conflicts } = await prepareReview(f)
  assert.deepEqual(conflicts.map(c => [c.number, c.reason]), [
    [1, 'add/add'], [2, 'binary'], [3, 'modify/delete'], [4, 'modify/delete'], [5, 'mode'], [6, 'overlap'],
  ])
  const choose = (number, choice) => resolveReview({ dir, number, choice })
  await assert.rejects(exportReview(dir, dest), /conflicts/)
  assert.equal(existsSync(dest), false)
  await assert.rejects(choose(2, 'other'))
  await assert.rejects(choose('2', 'remote'))
  await assert.rejects(choose(1, 'edited'))
  assert.match(text(worktree, 'sub/text'), /<<<<<<< local/)
  await assert.rejects(choose(6, 'edited'), /markers/)
  put(worktree, 'sub/text', 'almost\n>>>>>>> remote\n')
  await assert.rejects(choose(6, 'edited'), /markers/)
  await assert.rejects(choose(6, 'local'), /changed/)
  put(worktree, 'sub/text', 'version https://git-lfs.github.com/spec/v1\n')
  await assert.rejects(choose(6, 'edited'), /LFS/)
  put(worktree, 'sub/text', 'explicitly resolved\n', 0o755)
  await choose(6, 'edited')
  // Neither source is needed after preparation.
  for (const tree of [local, remote]) rmSync(tree, { recursive: true })
  assert.deepEqual((await choose(2, 'remote')).conflicts.map(c => c.number), [1, 3, 4, 5])
  await assert.rejects(choose(2, 'local'))
  await choose(1, 'remote')
  await choose(3, 'local')
  await choose(4, 'remote')
  assert.deepEqual((await choose(5, 'local')).conflicts, [])
  assert.deepEqual((await reviewInfo(dir)).conflicts, [])
  await exportReview(dir, dest)
  assert.equal(text(dest, 'add'), 'remote')
  assert.equal(text(dest, 'binary'), '\0remote')
  assert.equal(text(dest, 'mode'), 'local')
  assert.equal(mode(dest, 'mode'), 0o755)
  assert.equal(text(dest, 'sub/text'), 'explicitly resolved\n')
  assert.equal(mode(dest, 'sub/text'), 0o755)
  for (const path of ['delete here', 'delete there']) assert.equal(existsSync(join(dest, path)), false)
  put(worktree, 'sub/text', 'changed later')
  await assert.rejects(exportReview(dir, join(f.root, 'another')), /changed/)
})

test('unapproved bytes, executable bits, additions, links, Git pointer and review-state edits are not exportable', async t => {
  const f = fixture(t), { root, remote, dir, dest } = f
  put(remote, 'sub/a', 'content')
  const { worktree } = await prepareReview(f)
  const refuse = async () => {
    await assert.rejects(exportReview(dir, dest))
    assert.equal(existsSync(dest), false)
  }
  put(worktree, 'sub/a', 'changed')
  await refuse()
  put(worktree, 'sub/a', 'content', 0o755)
  await refuse()
  put(worktree, 'sub/a', 'content')
  put(worktree, 'extra', 'not authorized')
  await refuse()
  rmSync(join(worktree, 'extra'))
  linkSync(join(worktree, 'sub/a'), join(root, 'hard'))
  await refuse()
  rmSync(join(root, 'hard'))
  rmSync(join(worktree, 'sub/a'))
  await refuse()
  symlinkSync(join(remote, 'sub/a'), join(worktree, 'sub/a'))
  await refuse()
  rmSync(join(worktree, 'sub'), { recursive: true })
  symlinkSync(join(remote, 'sub'), join(worktree, 'sub'))
  await refuse()
  rmSync(join(worktree, 'sub'))
  put(worktree, 'sub/a', 'content')
  const pointer = text(worktree, '.git')
  put(worktree, '.git', 'gitdir: ' + remote)
  await refuse()
  put(worktree, '.git', pointer)
  await assert.rejects(exportReview(dir, join(worktree, 'another')))
  const state = JSON.parse(text(dir, 'review.json'))
  state.state.records[0].path = '../outside'
  put(dir, 'review.json', JSON.stringify(state))
  await refuse()
  assert.equal(text(remote, 'sub/a'), 'content')
})

test('empty baseline and unsafe, structurally ambiguous, case-colliding or oversized inputs', async t => {
  const f = fixture(t)
  await prepareReview(f)
  assert.deepEqual((await exportReview(f.dir, f.dest)).files, [])
  for (const path of ['.git/config', 'x/.GiT', '.gitattributes', 'git~1/config']) {
    const f = fixture(t)
    put(f.remote, path, 'untrusted')
    await assert.rejects(prepareReview(f), /excluded/)
  }
  for (const path of ['a', 'A/b', 'a/c']) {
    const f = fixture(t)
    put(f.local, 'A', 'ours')
    put(f.remote, path, 'theirs')
    await assert.rejects(prepareReview(f), /Colliding|directory/)
  }
  const large = fixture(t)
  put(large.remote, 'large', '')
  truncateSync(join(large.remote, 'large'), limits.bytes + 1)
  await assert.rejects(prepareReview(large), /limit/)
})

test('late worktree edits abort export and remove only the partial candidate', async t => {
  const f = fixture(t)
  put(f.remote, 'item', 'proposed')
  const { worktree } = await prepareReview(f)
  const open = fs.open
  t.mock.method(fs, 'open', async (file, flags, ...args) => {
    if (file === join(f.dest, 'item') && flags === 'wx') put(worktree, 'item', 'late edit')
    return open(file, flags, ...args)
  })
  await assert.rejects(exportReview(f.dir, f.dest), /changed/)
  assert.equal(existsSync(f.dest), false)
  assert.equal(text(worktree, 'item'), 'late edit')
  assert.equal(text(f.remote, 'item'), 'proposed')
})

for (const when of ['before custody', 'after custody', 'before deletion']) {
  test(`concurrent editor save ${when} survives side selection`, async t => {
    const f = fixture(t)
    put(f.base, 'item', 'original')
    put(f.local, 'item', 'changed here')
    if (when !== 'before deletion') put(f.remote, 'item', 'changed there')
    const { worktree } = await prepareReview(f)
    const rename = fs.rename
    let raced = false
    t.mock.method(fs, 'rename', async (from, to) => {
      if (from !== join(worktree, 'item')) return rename(from, to)
      raced = true
      if (when !== 'after custody') put(worktree, 'item', 'editor save')
      await rename(from, to)
      if (when === 'after custody') put(worktree, 'item', 'editor save')
    })
    await assert.rejects(resolveReview({ dir: f.dir, number: 1, choice: 'remote' }), /preserved/)
    assert.equal(raced, true)
    assert.equal(text(worktree, 'item'), 'editor save')
    assert.equal((await reviewInfo(f.dir)).conflicts.length, 1)
  })
}

test('manual conflict choices cannot read or overwrite external paths', async t => {
  const f = fixture(t), { dir, local, remote } = f
  put(local, 'sub/file', 'local')
  put(remote, 'sub/file', 'remote')
  const { worktree } = await prepareReview(f)
  rmSync(join(worktree, 'sub'), { recursive: true })
  symlinkSync(join(remote, 'sub'), join(worktree, 'sub'))
  for (const choice of ['edited', 'local', 'remote']) await assert.rejects(resolveReview({ dir, number: 1, choice }))
  assert.equal(text(remote, 'sub/file'), 'remote')
  assert.equal((await reviewInfo(dir)).conflicts.length, 1)
})
