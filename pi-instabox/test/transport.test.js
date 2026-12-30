import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createProvider } from '../provider.js'
import { transport } from '../transport.js'

const machine = 'm_abcdefghijklmno2', job = randomUUID(), id = 'abcd1234'
const started = { jobId: id, pid: 42 }
const terminal = { jobId: id, status: 'exited', exitCode: 124 }
const success = { exitCode: 0, timedOut: false, truncated: false, stderr: '', stdout: '{"ok":true}\n' }
const waitArgs = ['jobs', 'wait', machine, id, '--timeout', '2s', '--json']
const unknown = { status: 'unknown' }
async function scratch(t) {
  const home = await mkdtemp(join(tmpdir(), 'piib wire-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

// Receipt shapes from native CLI 0.8.959 on a loopback fixture. This suite
// uses recorders only; nothing in the argv or input is ever executed.
test('fixed image entry, stdin-only JSON, one detached start and a bounded wait', async () => {
  const calls = [], signal = new AbortController().signal
  const run = async (args, opts) => {
    calls.push([args, opts])
    return args.includes('--background') ? { ...started, extra: 'ignored' } : success
  }
  run.waitJob = async (args, opts) => { calls.push([args, opts]); return terminal }
  const wire = transport(run, machine, job, signal)
  const body = { kind: 'control', action: { text: '  "secret"\n $(example) --env ; 🚀  ' } }
  assert.deepEqual(await wire.start(), started)
  assert.deepEqual(await wire.request(body), { ok: true })
  assert.deepEqual(await wire.wait(id), { status: 'exited', exitCode: 124 })
  const cmd = ['--', 'sudo', '-n', '--', '/opt/pi-instabox/runtime/node_modules/.bin/node',
    '/opt/pi-instabox/app/remote/entry.mjs']
  assert.deepEqual(calls.map(([args]) => args), [
    ['exec', machine, '--background', '--json', ...cmd, 'start', job],
    ['exec', machine, '--stdin', '--json', '--timeout', '30', ...cmd, 'request', job],
    waitArgs,
  ])
  assert.deepEqual(calls.map(([, o]) => o.input), [undefined, JSON.stringify(body), undefined])
  assert.deepEqual(calls.map(([, o]) => o.timeout), [45_000, 45_000, 15_000])
  assert.ok(calls.every(([, o]) => o.signal === signal))
})

test('push only stage files, checking machine, paths, file count and byte count', async t => {
  const home = await scratch(t), calls = []
  let override
  const wire = transport(async (args, opts) => {
    calls.push([args, opts])
    return { id: machine, local: args[2], remote: args[3], kind: 'file', files: 1, compressedBytes: 2, ...override }
  }, machine, job)
  for (const name of ['input.json', 'input.bin']) {
    const local = join(home, name)
    await writeFile(local, '{}')
    await wire.push(local, name)
    assert.deepEqual(calls.at(-1)[0], ['push', machine, local, '/data/home/.piib/' + job + '/' + name, '-p', '--json'])
    assert.equal(calls.at(-1)[1].timeout, 120_000)
  }
  const local = join(home, 'input.json'), link = join(home, 'link/input.bin')
  await mkdir(dirname(link))
  await symlink(local, link)
  for (const name of ['../input.json', '/input.bin', 'remote/entry.mjs', 'package.json', 'input.bin/'])
    await assert.rejects(wire.push(local, name), /push failed/)
  for (const source of [home, local, link, '--help']) await assert.rejects(wire.push(source, 'input.bin'), /push failed/)
  assert.equal(calls.length, 2)
  for (override of [{ id: 'm_other' }, { local: 'other' }, { remote: 'other' }, { kind: 'dir' }, { files: 2 },
    { compressedBytes: 1 }, { error: 'secret' }]) await assert.rejects(wire.push(local, 'input.json'), /push failed/)
})

test('identity and JSON input limits, cancellation and invalid IDs fail before dispatch', async () => {
  let calls = 0
  const run = async () => { calls++ }
  run.waitJob = run
  for (const bad of ['--help', 'm_x;echo', 'm_x/path', [machine]]) assert.throws(() => transport(run, bad, job))
  for (const bad of ['--help', id, job + '\n', [job]]) assert.throws(() => transport(run, machine, bad))
  const wire = transport(run, machine, job)
  for (const bad of ['--help', job, '../id', [id]]) assert.deepEqual(await wire.wait(bad), unknown)
  for (const bad of [[], null, 1, { x: 1n }, { text: 'é'.repeat(65536) }]) await assert.rejects(wire.request(bad))
  const cancelled = transport(run, machine, job, AbortSignal.abort(Error('secret')))
  for (const reply of [cancelled.start(), cancelled.request({}), cancelled.wait(id)])
    await assert.rejects(reply, { name: 'AbortError', message: 'Cancelled.' })
  assert.equal(calls, 0)
})

test('bounded, complete outer and inner replies only; no raw diagnostics or retry', async () => {
  let out, calls = 0
  const run = async () => { calls++; if (out instanceof Error) throw out; return out }
  const wire = transport(run, machine, job)
  const max = { x: 'é'.repeat((512 * 1024 - 8) / 2) }
  out = { ...success, stdout: JSON.stringify(max) }
  assert.equal(Buffer.byteLength(out.stdout), 512 * 1024)
  assert.deepEqual(await wire.request({}), max)
  const bad = [
    { timedOut: true }, { timedOut: undefined }, { truncated: true }, { truncated: undefined }, { signal: 'KILL' },
    { oomKilled: true }, { invalidUtf8: true }, { exitCode: 1 }, { exitCode: undefined }, { stderr: 'secret' },
    { machineId: 'm_wrong' }, { error: 'secret' }, { stdout: out.stdout + ' ' },
    ...['[1]', 'null', '1', '{"ok":false}', '{"error":"secret"}', '{}{}', 'secret'].map(stdout => ({ stdout })),
  ]
  for (const change of bad) {
    out = { ...success, ...change }
    await assert.rejects(wire.request({}), { message: 'InstaBox request failed or returned incomplete evidence.' })
  }
  const starts = [null, {}, { ...started, pid: 0 }, { ...started, pid: 1.1 }, { ...started, jobId: '--help' },
    { ...started, error: 'secret' }, { ...started, truncated: true }, Error('secret')]
  for (out of starts) await assert.rejects(wire.start(), { message: 'InstaBox start failed or returned incomplete evidence.' })
  assert.equal(calls, 1 + bad.length + starts.length)
})

test('jobs wait: nonzero is terminal only with matching JSON, not timeout or ambiguous loss', async t => {
  const home = await scratch(t), bin = join(home, 'fake-cli.mjs')
  await writeFile(bin, `#!/usr/bin/env node
const { REPLY, CODE, HANG } = process.env
console.error('secret')
if (REPLY === 'invalid-utf8') {
  process.stdout.write('{"extra":"')
  process.stdout.write(Buffer.from([255]))
  process.stdout.write('","jobId":"abcd1234","status":"exited","exitCode":124}')
} else process.stdout.write(REPLY)
if (HANG) setTimeout(() => {}, 5000)
process.exitCode = Number(CODE)
`, { mode: 0o700 })
  const env = { HOME: home, TMPDIR: home, PATH: dirname(process.execPath) }
  const run = createProvider(bin, env), wire = transport(run, machine, job)
  for (const exitCode of [0, 7, 75, 124]) {
    env.CODE = String(exitCode)
    env.REPLY = JSON.stringify({ ...terminal, exitCode, extra: 'secret' })
    assert.deepEqual(await wire.wait(id), { status: 'exited', exitCode })
  }
  await assert.rejects(run(waitArgs), /InstaBox jobs failed \(exit 124\)/)
  for (env.REPLY of ['', 'secret', 'invalid-utf8', '{}{}', JSON.stringify({ error: 'secret' }),
    ...[{ status: 'running' }, { status: 'lost' }, { jobId: 'other' }, { machineId: 'm_other' },
      { exitCode: 0 }, { timedOut: true }, { truncated: true }].map(change => JSON.stringify({ ...terminal, ...change }))])
    assert.deepEqual(await wire.wait(id), unknown)
  env.REPLY = JSON.stringify(terminal)
  env.HANG = '1'
  assert.deepEqual(await run.waitJob(waitArgs, { timeout: 200 }), unknown)
})
