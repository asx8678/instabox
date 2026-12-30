import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { supervise } from '../remote/guard.mjs'

const options = { skip: process.platform === 'win32', timeout: 10_000 }
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const gone = (pid) => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })

function fixture(t, mode, budget = 5_000) {
  const cwd = mkdtempSync(join(tmpdir(), 'piib-guard-'))
  const entry = join(cwd, 'controller.mjs')
  const reportPath = join(cwd, 'report.json')
  const marker = join(cwd, 'ready.json')
  t.after(() => {
    try {
      const { pid } = read(marker)
      if (Number.isInteger(pid) && pid > 1) {
        process.kill(-pid, 0)
        process.kill(-pid, 'SIGKILL')
        assert.fail('Controller group was still running')
      }
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
  writeFileSync(entry, `
    import { spawn } from 'node:child_process'
    import { appendFileSync } from 'node:fs'
    const mode = process.argv[2]
    process.on('SIGTERM', () => {})
    const limit = setTimeout(() => process.exit(99), 12_000)
    if (mode === 'worker') {
      process.send('ready')
    } else {
      limit.unref()
      process.once('message', (armed) => {
        const ready = (worker) => appendFileSync('ready.json', JSON.stringify({ armed, pid: process.pid, worker }))
        if (mode === 'clean') {
          ready()
          return process.disconnect()
        }
        process.once('disconnect', () => process.exit(88))
        // Same group. This worker stays alive even if its parent is SIGKILLed.
        const worker = spawn(process.execPath, [import.meta.filename, 'worker'], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        })
        worker.once('message', () => {
          ready(worker.pid)
          if (mode === 'crash') process.kill(process.pid, 'SIGKILL')
        })
      })
    }
  `)
  const deadline = Date.now() + budget
  return { entry, args: [mode], cwd, env: {}, deadline, reportPath, marker }
}

async function run(t, mode, state, budget) {
  const { marker, ...config } = fixture(t, mode, budget)
  const report = await supervise(config)
  assert.deepEqual(read(config.reportPath), report)
  assert.equal(statSync(config.reportPath).mode & 0o777, 0o600)
  assert.equal(report.state, state)
  const { armed, pid, worker } = read(marker)
  assert.deepEqual(armed, { type: 'armed', deadline: config.deadline })
  assert.equal(report.pid, pid)
  if (mode !== 'clean') {
    assert.ok(worker > 1)
    gone(worker)
  }
  return report
}

test('guard arms the controller and records a clean exit privately', options, async (t) => {
  const report = await run(t, 'clean', 'exited')
  assert.equal(report.code, 0)
})

test('guard interrupts without restarting and kills a real orphan on controller death', options, async (t) => {
  const report = await run(t, 'crash', 'interrupted')
  assert.equal(report.signal, 'SIGKILL')
})

test('guard kills a stalled controller and worker even with a frozen wall clock', options, async (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const start = performance.now()
  await run(t, 'stall', 'expired', 1_500)
  assert.ok(performance.now() - start >= 1_500)
})

test('guard SIGTERM interrupts only the controller group and releases the listener', options, async (t) => {
  const before = process.listenerCount('SIGTERM')
  const pending = supervise(fixture(t, 'stall'))
  process.emit('SIGTERM')
  const report = await pending
  assert.equal(report.state, 'interrupted')
  assert.equal(process.listenerCount('SIGTERM'), before)
  gone(-report.pid)
})

test('guard does not claim a clean exit if group status is inaccessible', options, async (t) => {
  const kill = t.mock.method(process, 'kill', () => {
    throw Object.assign(Error('denied'), { code: 'EPERM' })
  })
  try {
    await run(t, 'clean', 'stop-unconfirmed')
  } finally {
    kill.mock.restore()
  }
})

test('guard refuses an expired deadline without starting the controller', options, async (t) => {
  const { marker, ...config } = fixture(t, 'clean', -1)
  const report = await supervise(config)
  assert.equal(report.state, 'expired')
  assert.equal(report.pid, null)
  assert.throws(() => read(marker), { code: 'ENOENT' })
})
