import { lstat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { digest } from './storage.js'
import { encodeProject, projectLimits } from './remote/project.mjs'
import { maxArchive, maxEnvelope, uuid } from './protocol.js'

const node = '/opt/pi-instabox/runtime/node_modules/.bin/node'
const entry = '/opt/pi-instabox/app/remote/entry.mjs'
const providerId = id => typeof id === 'string' && /^[a-z0-9]{1,32}$/.test(id)
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
function check(ok) { if (!ok) throw Error('Invalid InstaBox transport data.') }

export function transport(run, machineId, jobId, signal, autonomous = false) {
  check(typeof autonomous === 'boolean')
  check(typeof machineId === 'string' && /^m_[a-zA-Z0-9_-]{1,120}$/.test(machineId) && uuid(jobId))
  // Never run files from the upload directory. Both commands use the same
  // protected image entry; neither argv contains any part of the request.
  const exec = (verb, ...flags) => ['exec', machineId, ...flags, '--', 'sudo', '-n',
    ...(autonomous && verb === 'start' ? ['--preserve-env=PIIB_DEEPSEEK'] : []), '--', node, entry, verb, jobId]
  const guarded = (name, operation) => async (...args) => {
    try {
      signal?.throwIfAborted()
      const result = await operation(...args)
      signal?.throwIfAborted()
      return result
    } catch {
      // CLI diagnostics, paths and JSON parse errors can all contain user data.
      if (signal?.aborted) throw new DOMException('Cancelled.', 'AbortError')
      if (name === 'wait') return { status: 'unknown' }
      throw Error('InstaBox ' + name + ' failed or returned incomplete evidence.')
    }
  }
  const complete = out => object(out) && !('error' in out) && out.ok !== false &&
    (out.machineId === undefined || out.machineId === machineId) && [undefined, '', null].includes(out.signal) &&
    ['truncated', 'timedOut', 'oomKilled', 'invalidUtf8'].every(k => [undefined, false].includes(out[k]))
  async function cli(args, timeout, input) {
    const out = await run(args, { signal, timeout, input })
    check(complete(out) && [undefined, 0].includes(out.exitCode))
    return out
  }
  async function send(input) {
    signal?.throwIfAborted()
    check(input.startsWith('{') && Buffer.byteLength(input) <= 128 * 1024)
    const out = await cli(exec('request', '--stdin', '--json', '--timeout', '30'), 45_000, input)
    check(out.exitCode === 0 && out.timedOut === false && out.truncated === false && out.stderr === '' &&
      typeof out.stdout === 'string' && Buffer.byteLength(out.stdout) <= 512 * 1024)
    const result = JSON.parse(out.stdout)
    check(object(result) && !('error' in result) && result.ok !== false)
    return result
  }
  return {
    push: guarded('push', async (local, name) => {
      check(['input.json', 'input.bin'].includes(name) && isAbsolute(local) && basename(local) === name)
      const file = await lstat(local)
      check(file.isFile() && file.nlink === 1 && file.size > 0 &&
        file.size <= (name === 'input.json' ? maxEnvelope : maxArchive))
      const remote = '/data/home/.piib/' + jobId + '/' + name
      const out = await cli(['push', machineId, local, remote, '-p', '--json'], 120_000)
      check(out.id === machineId && out.local === local && out.remote === remote &&
        out.kind === 'file' && out.files === 1 && out.compressedBytes === file.size)
    }),
    start: guarded('start', async () => {
      const out = await cli(exec('start', '--background', '--json'), 45_000)
      check(providerId(out.jobId) && Number.isSafeInteger(out.pid) && out.pid > 0)
      return { jobId: out.jobId, pid: out.pid }
    }),
    request: guarded('request', async body => {
      check(object(body))
      const input = JSON.stringify(body)
      if (Buffer.byteLength(input) <= 128 * 1024) return send(input)
      // Split the canonical UTF-8 bytes, not the doubly escaped control JSON.
      // No command exists until the ordinary liveness-checked final request.
      const { kind, binding, revision, id, action } = JSON.parse(input)
      const { decisionId, text } = action ?? {}
      check(!autonomous && kind === 'control' && Object.keys(body).length === 5 && binding?.jobId === jobId &&
        uuid(id) && Number.isSafeInteger(revision) && revision > 0 && action?.kind === 'model' &&
        Object.keys(action).length === 3 && uuid(decisionId) && decisionId !== id && typeof text === 'string' &&
        Buffer.byteLength(text) <= projectLimits.bundleBytes && encodeProject(JSON.parse(text)) === text)
      const bytes = Buffer.from(text), split = Math.ceil(bytes.length / 2)
      const payload = { decisionId, size: bytes.length, digest: digest(bytes) }
      const ref = { binding, revision, id, payload }
      for (const index of [0, 1]) {
        const part = index ? bytes.subarray(split) : bytes.subarray(0, split)
        const ack = await send(JSON.stringify({ kind: 'control-part', ...ref, index, data: part.toString('base64') }))
        check(ack.index === index && ack.digest === digest(part))
      }
      return send(JSON.stringify({ kind, ...ref }))
    }),
    wait: guarded('wait', async id => {
      check(providerId(id))
      const args = ['jobs', 'wait', machineId, id, '--timeout', '2s', '--json']
      const out = await run.waitJob(args, { signal, timeout: 15_000 })
      check(complete(out) && out.status === 'exited' && out.jobId === id && Number.isInteger(out.exitCode) &&
        out.exitCode >= 0 && out.exitCode <= 255)
      return { status: 'exited', exitCode: out.exitCode }
    }),
  }
}
