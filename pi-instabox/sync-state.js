import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { check, optional } from './client.js'
import { digest, publish } from './storage.js'
import { transactionState } from './sync-apply.js'

function privateDir(path) {
  try { mkdirSync(path, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  const st = lstatSync(path)
  check(st.isDirectory() && st.uid === process.geteuid() && !(st.mode & 0o077) && realpathSync(path) === path,
    'Expected an owner-only sync directory outside the project.')
  return path
}

// The lock is per checkout, not per VM. A single writer advances the baseline
// and the transaction pointer. A crash never authorizes a second apply.
function claim(root) {
  const path = join(root, 'writer.json'), owner = { pid: process.pid, token: randomUUID() }
  const busy = 'Another sync is active for this checkout.'
  try { publish(path, owner) } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const prior = optional(path)
    check(Number.isSafeInteger(prior?.pid) && prior.pid > 0 && /^[a-f0-9-]{36}$/.test(prior.token), busy)
    try { process.kill(prior.pid, 0); throw Error(busy) } catch (e) { if (e.code !== 'ESRCH') throw Error(busy) }
    // Exactly one reaper for this particular dead owner, not just this PID.
    const ticket = join(root, 'reap-' + prior.token)
    try { publish(ticket, owner) } catch { throw Error(busy) }
    try {
      check(optional(path)?.token === prior.token, busy)
      unlinkSync(path)
      publish(path, owner)
    } finally { unlinkSync(ticket) }
  }
  return () => { if (optional(path)?.token === owner.token) unlinkSync(path) }
}

export async function withSyncState({ home, repo, target }, fn) {
  const stat = lstatSync(repo, { bigint: true })
  check(stat.isDirectory() && home !== repo && !home.startsWith(repo + '/'), 'Keep InstaBox state outside the checkout.')
  const project = privateDir(join(privateDir(join(home, 'sync')), digest(repo)))
  const root = privateDir(join(project, target)), file = join(root, 'state.json')
  const identity = `${stat.dev}:${stat.ino}`
  const release = claim(project)
  // A process lock goes away on restart. This checkout-wide fence stays
  // until the target's intent and durable filesystem receipt agree again.
  const fence = join(project, 'recovery.json')
  try {
    let owner = optional(fence)
    check(!owner || (owner.target === target && owner.identity === identity),
      `Interrupted sync for this checkout. Inspect /instabox conflicts ${owner?.target} before using another worker.`)
    const state = optional(file) ?? { version: 1, repo, identity, target, owned: [] }
    check(state.version === 1 && state.repo === repo && state.target === target && state.identity === identity &&
      Array.isArray(state.owned), 'Checkout identity or sync state changed.')
    function save(changes) {
      const next = { ...state, ...changes }
      if (next.pending && !owner) {
        owner = { target, identity }
        publish(fence, owner) // before intent, always before the first checkout write
      }
      publish(file, next, true)
      Object.assign(state, changes)
      if (!state.pending && owner) {
        unlinkSync(fence)
        owner = null
      }
    }
    // At most one transaction is outstanding. Its durable result, not the
    // return from an interrupted command, determines the next common base.
    async function settle() {
      const tx = state.pending
      if (!tx) return
      const status = await transactionState(tx.dir)
      if (status === 'pending') return
      if (tx.kind === 'merge') {
        if (status === 'applied') {
          const undo = { dir: tx.dir, owned: state.owned, before: state.head, adopted: tx.head.base }
          save({ head: tx.head, owned: tx.owned, undo, review: null, pending: null })
        } else {
          check(['aborted', 'missing', 'undone'].includes(status), 'Unrecognized merge receipt.')
          save({ pending: null })
        }
      } else {
        check(tx.kind === 'undo' && ['applied', 'undone'].includes(status), 'Unrecognized undo receipt.')
        if (status === 'applied') return save({ pending: null })
        // A later, independently approved upload must not be rolled back on the VM.
        const head = state.head.base === state.undo.adopted ? state.undo.before : state.head
        save({ head, owned: state.undo.owned, review: null, undo: null, pending: null })
      }
    }
    await settle()
    // A crash can occur on either side of publishing the per-target state.
    if (owner && !state.pending) {
      unlinkSync(fence)
      owner = null
    }
    async function transact(tx, apply) {
      if (!state.pending) save({ pending: tx })
      else check(state.pending === tx, 'A different transaction requires recovery.')
      try {
        await apply()
      } finally {
        await settle()
        if (state.pending) throw Error(`Local sync interrupted. Files may be partially changed. ` +
          `Keep ${tx.dir} and inspect /instabox undo ${target} before proceeding.`)
      }
    }
    return await fn({ root, state, save, transact })
  } finally { release() }
}
