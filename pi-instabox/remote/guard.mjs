import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { publish } from '../storage.js'

// Diagnostic only: every descendant must stay in the controller's POSIX group.
// The leader can already be dead. Only ESRCH confirms the whole group is gone.
async function stopGroup(pid, state) {
  if (!Number.isInteger(pid) || pid <= 1) return 'stop-unconfirmed'
  try {
    process.kill(-pid, 'SIGKILL')
    if (state === 'exited') state = 'interrupted' // Left live descendants behind.
    const limit = performance.now() + 2_000
    do {
      await delay(20)
      process.kill(-pid, 0)
    } while (performance.now() < limit)
  } catch (error) {
    if (error.code === 'ESRCH') return state
  }
  return 'stop-unconfirmed'
}

export async function supervise({ entry, args = [], cwd, env = {}, deadline, reportPath, binding, stopWorkload }) {
  if (process.platform === 'win32') throw Error('POSIX process groups required.')
  if (!Number.isSafeInteger(deadline)) throw Error('Invalid guard deadline.')
  if (!entry || !env || !reportPath) throw Error('Missing guard launch parameters.')
  // A wall-clock jump may shorten but never extend the initial budget.
  const cutoff = performance.now() + (deadline - Date.now())
  const left = () => Math.min(deadline - Date.now(), cutoff - performance.now())
  let child
  function record(state) {
    const report = {
      state,
      pid: child?.pid ?? null,
      reportedAt: Date.now(),
      ...(binding && { binding }),
      deadline,
      code: child?.exitCode ?? null,
      signal: child?.signalCode ?? null,
    }
    publish(reportPath, report)
    return report
  }
  if (left() <= 0) return record('expired')

  const { promise, resolve } = Promise.withResolvers()
  const interrupt = () => resolve('interrupted')
  let timer
  function checkDeadline() {
    const ms = left()
    if (ms <= 0) resolve('expired')
    else timer = setTimeout(checkDeadline, Math.min(ms, 250))
    return ms > 0
  }
  function arm() {
    if (checkDeadline()) child.send({ type: 'armed', deadline })
  }

  process.on('SIGTERM', interrupt)
  try {
    try {
      child = spawn(process.execPath, [entry, ...args], {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
    } catch {
      return record('interrupted')
    }
    child.on('error', interrupt)
    child.once('exit', (code) => resolve(left() <= 0 ? 'expired' : code === 0 ? 'exited' : 'interrupted'))
    child.once('spawn', arm)
    const outcome = await promise
    child.off('spawn', arm)
    clearTimeout(timer)
    let state = child.pid ? await stopGroup(child.pid, outcome) : 'interrupted'
    // The Linux service is outside the controller's process group. Check it
    // even after a normal exit, never inferring quiescence from child.exit.
    if (stopWorkload) {
      try { if (await stopWorkload() !== true) state = 'stop-unconfirmed' }
      catch { state = 'stop-unconfirmed' }
    }
    return record(state)
  } finally {
    process.off('SIGTERM', interrupt)
    if (child?.connected) child.disconnect()
    child?.unref()
  }
}
