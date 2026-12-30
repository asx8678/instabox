import { execFile } from 'node:child_process'
import { plain } from '../../remote/sync-wire.mjs'
import { isDeepStrictEqual, promisify } from 'node:util'
import { command, prefix, suffix } from '../../sync-wire.js'

// Only the fixed wire program and its inert packet are allowed on stdin.
export async function runSyncFixture(args, { input, signal, timeout }, root) {
  if (!Array.isArray(args) || !isDeepStrictEqual(args, command(args[1], args.includes('330'))) || typeof input !== 'string' ||
      !input.startsWith(prefix) || !input.endsWith(suffix) || input.length > 54 * 1024 * 1024 ||
      !/^[A-Za-z0-9+/]+={0,2}\.[A-Za-z0-9+/]*={0,2}$/.test(input.slice(prefix.length, -suffix.length)))
    throw Error('Not a sync exec.')
  const home = await plain(root)
  const task = promisify(execFile)(process.execPath, ['--input-type=module', '-'], {
    cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, signal, timeout: Math.min(timeout ?? 60_000, 60_000),
    killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
  })
  task.child.stdin.on('error', () => {})
  task.child.stdin.end(input)
  const { stdout, stderr } = await task
  return { stdout, stderr, exitCode: 0, timedOut: false, truncated: false }
}
