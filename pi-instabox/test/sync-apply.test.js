import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { applyLocal, captureLocal, transactionState, undoLocal } from '../sync-apply.js'
import { manifestTree } from '../workspace.js'
import { digest } from '../storage.js'

function write(root, path, body, mode) {
  const file = join(root, path)
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  if (mode) fs.chmodSync(file, mode)
}
const text = file => fs.readFileSync(file, 'utf8')
const perm = file => fs.statSync(file).mode & 0o777

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'piib-apply-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo'), dir = join(root, 'txn'), before = join(root, 'before'), after = join(root, 'after')
  fs.mkdirSync(repo)
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture',
    '-c', 'user.email=test@invalid', ...args], { cwd: repo, encoding: 'utf8', env: {
    PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
  } }).trim()
  git('init', '-q', '--template=')
  write(repo, 'a', 'base')
  write(repo, 'src/b', 'old b')
  write(repo, '.gitignore', '*.ignored\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  const opts = { repo, dir, confirm: async () => true, context: 'box 7' }
  async function plan(change = () => {}, owned = []) {
    const expected = await captureLocal(repo, before, owned)
    fs.cpSync(before, after, { recursive: true })
    change(after)
    return { ...opts, before, after, expected, desired: (await manifestTree(after)).digest, owned }
  }
  return { root, repo, dir, git, plan, opts, index: join(repo, '.git/index') }
}

test('preserve raw stage, refs, dirty preimages and perms; binary, deletions, modes and literal Unicode additions', async t => {
  const { repo, dir, git, plan, index, opts } = fixture(t)
  write(repo, 'a', 'staged')
  write(repo, 'mode', 'run')
  git('add', '.')
  write(repo, 'a', 'dirty\r\n', 0o640)
  write(repo, 'mode', 'run', 0o600)
  write(repo, 'unrelated', 'private')
  const head = git('rev-parse', 'HEAD'), rawIndex = fs.readFileSync(index), stamp = fs.statSync(index).mtimeMs
  const bytes = Buffer.from([0, 13, 255, 9, 0, 10]), name = 'new dir/雪 [x]*.bin'
  const op = await plan(after => {
    write(after, 'a', bytes)
    fs.unlinkSync(join(after, 'src/b'))
    fs.chmodSync(join(after, 'mode'), 0o755)
    write(after, name, bytes, 0o755)
  })
  assert.equal(op.expected.indexDigest, digest(rawIndex))
  assert.equal(await transactionState(dir), 'missing')
  function approve(msg) {
    for (const s of ['box 7', 'modify', 'delete', 'mode', 'add', name, digest(bytes).slice(0, 10), op.desired.slice(0, 10)])
      assert.ok(msg.includes(s), msg)
    return true
  }
  await applyLocal({ ...op, confirm: approve })
  assert.equal(await transactionState(dir), 'applied')
  assert.deepEqual(fs.readFileSync(join(repo, 'a')), bytes)
  assert.equal(perm(join(repo, 'a')), 0o640)
  assert.equal(perm(join(repo, 'mode')), 0o700)
  assert.equal(perm(join(repo, name)), 0o755)
  assert.deepEqual(fs.readFileSync(join(repo, name)), bytes)
  assert.ok(!fs.existsSync(join(repo, 'src/b')))
  assert.deepEqual(fs.readFileSync(index), rawIndex)
  assert.equal(fs.statSync(index).mtimeMs, stamp)
  write(repo, 'unrelated', 'later')
  write(repo, 'new dir/extra', 'also later')
  await undoLocal({ ...opts, confirm: approve })
  assert.equal(await transactionState(dir), 'undone')
  assert.equal(text(join(repo, 'a')), 'dirty\r\n')
  assert.equal(text(join(repo, 'src/b')), 'old b')
  assert.equal(perm(join(repo, 'mode')), 0o600)
  assert.ok(!fs.existsSync(join(repo, name)))
  assert.equal(text(join(repo, 'unrelated')), 'later')
  assert.equal(text(join(repo, 'new dir/extra')), 'also later')
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.deepEqual(fs.readFileSync(index), rawIndex)
  assert.equal(fs.statSync(index).mtimeMs, stamp)
  await assert.rejects(undoLocal(opts))
})

test('owned files are exact, disappear on deletion, may become tracked, and cannot turn into ignored or blocked paths', async t => {
  const { root, repo, git } = fixture(t)
  let n = 0
  const own = ['x/file *']
  const capture = () => captureLocal(repo, join(root, 'input-' + n++), own)
  write(repo, 'x/file other', 'unrelated')
  write(repo, own[0], 'owned')
  assert.deepEqual((await capture()).files.map(f => f.path), ['.gitignore', 'a', 'src/b', own[0]])
  git('--literal-pathspecs', 'add', '--', own[0])
  assert.equal((await capture()).files.length, 4)
  git('--literal-pathspecs', 'rm', '--cached', '-q', '--', own[0])
  fs.unlinkSync(join(repo, own[0]))
  assert.equal((await capture()).files.length, 3)
  write(repo, '.git/info/exclude', 'x/\n')
  write(repo, own[0], 'ignored')
  await assert.rejects(capture(), /ignored/)
  fs.renameSync(join(repo, 'x'), join(root, 'elsewhere'))
  fs.symlinkSync(join(root, 'elsewhere'), join(repo, 'x'))
  await assert.rejects(capture(), /Blocked/)
})

test('no-op still requires exact true, fresh checkout and explicit undo', async t => {
  const { plan, dir, opts } = fixture(t)
  const op = await plan()
  for (const confirm of [undefined, () => 'yes', () => 1, async () => false])
    await assert.rejects(applyLocal({ ...op, confirm }), /not confirmed/)
  assert.equal(await transactionState(dir), 'missing')
  await applyLocal({ ...op, confirm: msg => msg.includes('No file changes') })
  await assert.rejects(undoLocal({ ...opts, confirm: () => null }), /not confirmed/)
  assert.equal(await transactionState(dir), 'applied')
  await undoLocal(opts)
  assert.equal(await transactionState(dir), 'undone')
})

test('merge and rollback verify the raw Git identity, even on a branch with identical HEAD and index', async t => {
  const { repo, git, plan, opts, index } = fixture(t)
  const original = git('symbolic-ref', 'HEAD'), other = 'refs/heads/other-branch'
  git('branch', 'other-branch')
  const op = await plan(after => write(after, 'a', 'modified'))
  const raw = fs.readFileSync(index)
  git('symbolic-ref', 'HEAD', other)
  assert.deepEqual(fs.readFileSync(index), raw)
  await assert.rejects(applyLocal(op), /changed/)
  assert.equal(text(join(repo, 'a')), 'base')
  git('symbolic-ref', 'HEAD', original)
  await applyLocal(op)
  await assert.rejects(undoLocal({ ...opts, confirm: async () => {
    git('symbolic-ref', 'HEAD', other)
    return true
  } }), /changed/)
  await assert.rejects(undoLocal(opts), /changed/)
  git('symbolic-ref', 'HEAD', original)
  git('add', 'a')
  await assert.rejects(undoLocal(opts), /changed/)
  assert.equal(text(join(repo, 'a')), 'modified')
  fs.writeFileSync(index, raw)
  await undoLocal(opts)
  assert.equal(text(join(repo, 'a')), 'base')
})

for (const what of ['index', 'HEAD', 'unrelated tracked', 'parent replacement', 'same-byte replacement', 'after', 'before', 'abort']) {
  test('stale approval: ' + what, async t => {
    const { repo, plan, git, root, dir } = fixture(t)
    const op = await plan(after => write(after, 'src/b', 'new b'))
    const abort = new AbortController()
    await assert.rejects(applyLocal({ ...op, signal: abort.signal, confirm: () => {
      if (what === 'index') git('update-index', '--assume-unchanged', 'a')
      if (what === 'HEAD') git('commit', '--allow-empty', '-qm', 'later')
      if (what === 'unrelated tracked') write(repo, 'a', 'other')
      if (what === 'parent replacement') {
        fs.renameSync(join(repo, 'src'), join(root, 'moved'))
        fs.mkdirSync(join(repo, 'src'))
        fs.renameSync(join(root, 'moved/b'), join(repo, 'src/b'))
      }
      if (what === 'same-byte replacement') {
        fs.renameSync(join(repo, 'src/b'), join(root, 'moved'))
        write(repo, 'src/b', 'old b')
      }
      if (what === 'after' || what === 'before') write(op[what], 'src/b', 'tampered')
      if (what === 'abort') abort.abort()
      return true
    } }))
    assert.equal(text(join(repo, 'src/b')), 'old b')
    assert.ok(['missing', 'aborted'].includes(await transactionState(dir)))
  })
}

for (const what of ['untracked', 'ignored', 'symlink parent', 'hardlink', 'collision after approval']) {
  test('addition blocker: ' + what, async t => {
    const { root, repo, plan } = fixture(t)
    const name = what === 'ignored' ? 'x.ignored' : 'new/file'
    const op = await plan(after => { write(after, 'a', 'other'); write(after, name, 'new') })
    if (what === 'untracked') write(repo, name, 'mine')
    if (what === 'symlink parent') fs.symlinkSync(root, join(repo, 'new'))
    if (what === 'hardlink') {
      fs.mkdirSync(join(repo, 'new'))
      fs.linkSync(join(repo, 'a'), join(repo, name))
    }
    await assert.rejects(applyLocal({ ...op, confirm: () => {
      if (what === 'collision after approval') write(repo, name, 'mine')
      return true
    } }))
    assert.equal(text(join(repo, 'a')), 'base')
    assert.ok(!fs.existsSync(join(root, 'file')))
    if (what === 'untracked' || what === 'collision after approval') assert.equal(text(join(repo, name)), 'mine')
    if (what === 'ignored') assert.ok(!fs.existsSync(join(repo, name)))
  })
}

test('undo refuses later edits on any postimage, even inside confirmation, before touching other paths', async t => {
  const { repo, dir, plan, opts } = fixture(t)
  const op = await plan(after => { write(after, 'a', 'merged'); write(after, 'other', 'new') })
  await applyLocal(op)
  await assert.rejects(undoLocal({ ...opts, confirm: () => { write(repo, 'a', 'later'); return true } }))
  assert.equal(await transactionState(dir), 'applied')
  assert.equal(text(join(repo, 'a')), 'later')
  assert.equal(text(join(repo, 'other')), 'new')
})

test('interrupted replacement has durable custody and can be explicitly compensated', async t => {
  const { repo, dir, plan, opts } = fixture(t)
  const op = await plan(after => { write(after, 'a', 'merged'); write(after, 'src/b', 'new b') })
  const link = fs.linkSync
  const fault = t.mock.method(fs, 'linkSync', (src, dest) => {
    if (dest === join(repo, 'src/b')) throw Error('disk failure during install')
    return link(src, dest)
  })
  await assert.rejects(applyLocal(op), /disk failure/)
  fault.mock.restore()
  assert.equal(await transactionState(dir), 'pending')
  assert.equal(text(join(repo, 'a')), 'merged')
  assert.ok(!fs.existsSync(join(repo, 'src/b')))
  await assert.rejects(undoLocal({ ...opts, confirm: () => false }))
  await undoLocal(opts)
  assert.equal(await transactionState(dir), 'aborted')
  assert.equal(text(join(repo, 'a')), 'base')
  assert.equal(text(join(repo, 'src/b')), 'old b')
})

test('late concurrent writer wins no-clobber installation; uncertain rollback stays pending', async t => {
  const { repo, dir, plan, opts } = fixture(t)
  const op = await plan(after => write(after, 'a', 'merged'))
  const link = fs.linkSync
  const race = t.mock.method(fs, 'linkSync', (src, dest) => {
    if (dest === join(repo, 'a')) write(repo, 'a', 'racing editor')
    return link(src, dest)
  })
  await assert.rejects(applyLocal(op), { code: 'EEXIST' })
  race.mock.restore()
  assert.equal(await transactionState(dir), 'pending')
  await assert.rejects(undoLocal(opts))
  assert.equal(text(join(repo, 'a')), 'racing editor')
  assert.equal(text(join(dir, 'old-0')), 'base')
})

test('resume an interrupted undo after linking the original but before releasing custody', async t => {
  const { repo, plan, dir, opts } = fixture(t)
  const op = await plan(after => { write(after, 'a', 'merged'); write(after, 'extra/file', 'new') })
  await applyLocal(op)
  const unlink = fs.unlinkSync
  const fault = t.mock.method(fs, 'unlinkSync', file => {
    if (file === join(dir, 'old-0')) throw Error('interrupted release')
    return unlink(file)
  })
  await assert.rejects(undoLocal(opts), /interrupted release/)
  fault.mock.restore()
  assert.equal(await transactionState(dir), 'pending')
  assert.equal(fs.statSync(join(repo, 'a')).nlink, 2)
  await undoLocal(opts)
  assert.equal(text(join(repo, 'a')), 'base')
  assert.equal(fs.statSync(join(repo, 'a')).nlink, 1)
  assert.ok(!fs.existsSync(join(repo, 'extra')))
  assert.equal(await transactionState(dir), 'undone')
})

test('abort between paths leaves preimages recoverable without reverting unrelated edits', async t => {
  const { repo, plan, dir, opts } = fixture(t)
  const op = await plan(after => { write(after, 'a', 'merged'); write(after, 'src/b', 'second') })
  const controller = new AbortController(), link = fs.linkSync
  const fault = t.mock.method(fs, 'linkSync', (src, dest) => {
    link(src, dest)
    if (dest === join(repo, 'a')) controller.abort()
  })
  await assert.rejects(applyLocal({ ...op, signal: controller.signal }), { name: 'AbortError' })
  fault.mock.restore()
  assert.equal(await transactionState(dir), 'pending')
  assert.equal(text(join(repo, 'src/b')), 'old b')
  write(repo, 'src/b', 'newer edit')
  await undoLocal(opts)
  assert.equal(text(join(repo, 'a')), 'base')
  assert.equal(text(join(repo, 'src/b')), 'newer edit')
})

test('linked worktree has its own index identity and no write through the primary checkout', async t => {
  const { root, git, index, repo, opts } = fixture(t)
  const linked = join(root, 'worktree'), before = join(root, 'before'), after = join(root, 'after')
  git('worktree', 'add', '--quiet', '--detach', linked, 'HEAD')
  const rawMain = fs.readFileSync(index), linkedIndex = join(repo, '.git/worktrees/worktree/index')
  const rawLinked = fs.readFileSync(linkedIndex)
  const expected = await captureLocal(linked, before)
  assert.equal(expected.indexDigest, digest(rawLinked))
  fs.cpSync(before, after, { recursive: true })
  write(after, 'a', 'linked')
  await applyLocal({ ...opts, repo: linked, before, after, expected, desired: (await manifestTree(after)).digest })
  assert.equal(text(join(linked, 'a')), 'linked')
  assert.equal(text(join(repo, 'a')), 'base')
  await assert.rejects(undoLocal(opts))
  await undoLocal({ ...opts, repo: linked })
  assert.equal(text(join(linked, 'a')), 'base')
  assert.deepEqual(fs.readFileSync(index), rawMain)
  assert.deepEqual(fs.readFileSync(linkedIndex), rawLinked)
})
