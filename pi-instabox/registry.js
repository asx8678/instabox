import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, publish } from './storage.js'

const hash = (obj) => digest(JSON.stringify(obj))
const now = () => new Date().toISOString()
const empty = (scope) => ({ scope, revision: 0, machines: [], snapshots: [], operations: [] })
const fresh = () => ({ version: 2, scopes: {} })
const valid = (db) => Array.isArray(db?.machines) && Array.isArray(db?.snapshots)

export function scopeKey({ endpoint, account, workspace }) {
  if (![endpoint, account, workspace].every((s) => typeof s === 'string' && s.length > 0))
    throw Error('Unknown InstaBox scope.')
  return hash([endpoint, account, workspace])
}

// No callbacks into the UI or the provider while this lock is held. A stale
// lock never authorizes overwriting the old registry or replaying an operation.
function locked(home, commit) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const lock = join(home, 'operation.lock')
  try { writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }) }
  catch (e) {
    if (e.code === 'EEXIST') throw Error('Another operation holds ' + lock + '. Check the owner before recovery.')
    throw e
  }
  try { return commit() } finally { unlinkSync(lock) }
}

export async function openRegistry(home, scope, confirm) {
  const key = scopeKey(scope)
  const file = join(home, 'registry.json')
  const backup = file + '.v1.bak'
  const read = () => {
    if (!existsSync(file)) {
      if (existsSync(backup)) throw Error('Interrupted registry migration. Inspect the backup.')
      return fresh()
    }
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (value?.version === 2 && value.scopes && typeof value.scopes === 'object' && !Array.isArray(value.scopes))
      return value
    if (value?.version === undefined && valid(value)) return value
    throw Error('Invalid registry.')
  }
  let root = read()
  if (!root.version) {
    const original = root
    if (await confirm?.(`Bind the legacy registry (${original.machines.length} machines, ${original.snapshots.length} snapshots) to ${JSON.stringify(scope)}? Confirm only if every record belongs here. Keep a v1 backup.`) !== true)
      throw Error('Legacy registry needs explicit scope confirmation.')
    root = locked(home, () => {
      if (hash(read()) !== hash(original)) throw Error('Registry changed during migration.')
      if (!existsSync(backup)) publish(backup, original)
      else if (hash(JSON.parse(readFileSync(backup))) !== hash(original))
        throw Error('Interrupted registry migration with a conflicting backup.')
      const migrated = fresh()
      migrated.scopes[key] = { ...empty(scope), machines: original.machines, snapshots: original.snapshots }
      publish(file, migrated, true)
      return migrated
    })
  }
  const db = root.scopes[key] ?? empty(scope)
  if (!valid(db) || !Array.isArray(db.operations) || !Number.isSafeInteger(db.revision) || scopeKey(db.scope) !== key)
    throw Error('Invalid scoped registry.')
  let expected = hash(db)
  function save() {
    locked(home, () => {
      const current = read()
      if (current.version !== 2 || hash(current.scopes[key] ?? empty(scope)) !== expected)
        throw Error('Registry changed. Reconcile before another operation.')
      db.revision++
      current.scopes[key] = db
      publish(file, current, true)
      expected = hash(db)
    })
  }
  return { db, save }
}

export const unresolved = (op) => ['approval', 'active', 'uncertain'].includes(op.phase)

// One in-flight mutation per scope. Every provider mutation has a durable
// request before dispatch, and a separate commit of its matching evidence.
export function operation({ db, save }, { confirm, signal, checkScope }) {
  let op
  function commit(phase) {
    op.phase = phase
    op.updated = now()
    save()
  }
  async function approve(intent, message) {
    const busy = db.operations.find(unresolved)
    if (busy) throw Error(`Another operation needs reconciliation: /instabox reconcile ${busy.id}`)
    signal?.throwIfAborted()
    const id = 'op_' + randomUUID()
    const revision = db.revision + 1
    const preview = `${message}\nScope: ${JSON.stringify(db.scope)}\nOperation: ${id}`
    const approvalDigest = hash({ intent, preview, revision })
    op = { id, revision, pid: process.pid, intent, approvalDigest, created: now(), steps: [] }
    db.operations.unshift(op)
    commit('approval')
    const accepted = await confirm(preview)
    signal?.throwIfAborted()
    if (accepted !== true) throw Error('Cancelled before any cloud change.')
    if (hash({ intent, preview, revision: db.revision }) !== approvalDigest) throw Error('Approval changed.')
    op.approved = now()
    commit('active') // scoped compare-and-swap after confirmation
    return true
  }
  async function dispatch(kind, args, subject, cleanup = false) {
    if (!op?.approved || op.phase !== 'active' || op.steps.at(-1)?.status === 'dispatching')
      throw Error('Unresolved provider action.')
    await checkScope(cleanup)
    if (!cleanup) signal?.throwIfAborted()
    op.steps.push({ kind, args, requestDigest: hash(args), subject, at: now(), status: 'dispatching' })
    commit('active')
  }
  function receipt(id, status = 'confirmed') {
    Object.assign(op.steps.at(-1), { id, status, observed: now() })
    commit('active')
  }
  function finish(success) {
    if (!op) return
    const uncertain = op.steps.at(-1)?.status === 'dispatching'
    commit(uncertain ? 'uncertain' : success ? 'done' : 'failed')
    return uncertain ? op.id : undefined
  }
  return { approve, dispatch, receipt, finish }
}
