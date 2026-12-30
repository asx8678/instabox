// The only Git repository used by sync is created here, under an empty private
// directory. No Git calls once the linked worktree exists, even to inspect it.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { limits } from './workspace.js'

const run = promisify(execFile)

export async function reviewGit(dir, local) {
  const repo = join(dir, 'repository')
  const env = {
    PATH: '/usr/bin:/bin', HOME: dir, LC_ALL: 'C', GIT_DIR: repo,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_ALLOC_LIMIT: String(4 * limits.bytes),
  }
  const deadline = Date.now() + 60000
  async function git(args, input) {
    const timeout = Math.min(15000, deadline - Date.now())
    if (timeout < 1) throw Error('Review Git deadline exceeded.')
    const task = run('/usr/bin/git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'core.fsmonitor=false', ...args,
    ], { cwd: dir, env, encoding: 'buffer', maxBuffer: limits.bytes, killSignal: 'SIGKILL', timeout })
    task.child.stdin?.on('error', () => {}) // Early exit is reported by execFile.
    task.child.stdin?.end(input)
    try {
      const { stdout, stderr } = await task
      if (!stderr.length) return { bytes: stdout, conflict: false }
    } catch (e) {
      // merge-file reports a conflict count, clipped to 127. Other statuses,
      // truncated output, diagnostics or signals are not usable merge results.
      if (args[0] === 'merge-file' && Number.isInteger(e.code) && e.code > 0 && e.code <= 127 &&
          !e.stderr.length && !e.killed && e.stdout.includes('<<<<<<< local'))
        return { bytes: e.stdout, conflict: true }
    }
    throw Error('Review Git ' + args[0] + ' failed.')
  }

  await fs.mkdir(repo, { mode: 0o700 }) // Claim the empty state even if two preparations raced.
  await git(['init', '--bare', '--quiet', '--template=', '--object-format=sha1'])
  // Only length-delimited data and quoted, preflighted paths enter fast-import.
  const chunks = [Buffer.from('commit refs/heads/local\ncommitter InstaBox <offline@example.invalid> 1 +0000\ndata 0\n\n')]
  for (const [path, { mode, bytes }] of local) {
    chunks.push(Buffer.from(`M ${mode.toString(8)} inline ${JSON.stringify(path)}\ndata ${bytes.length}\n`), bytes, Buffer.from('\n'))
  }
  chunks.push(Buffer.from('\ndone\n'))
  await git(['fast-import', '--quiet', '--done'], Buffer.concat(chunks))
  await git(['read-tree', 'refs/heads/local'])

  return {
    async merge(local, base, remote) {
      const names = ['local', 'base', 'remote']
      const paths = names.map(name => join(dir, name))
      const inputs = [local, base, remote]
      for (const [i, path] of paths.entries()) await fs.writeFile(path, inputs[i], { flag: 'wx', mode: 0o600 })
      const result = await git(['merge-file', '-p', '--diff3', '--', ...names])
      for (const path of paths) await fs.unlink(path)
      return result
    },
    async createWorktree() {
      await git(['worktree', 'add', '--quiet', '--detach', '--no-checkout', 'worktree', 'refs/heads/local'])
      // Fresh repository, fixed worktree ID. Install the synthetic index, never
      // asking checkout to interpret the files or any worktree configuration.
      await fs.rename(join(repo, 'index'), join(repo, 'worktrees/worktree/index'))
    },
  }
}
