import { unresolved } from './registry.js'
import { idleSeconds } from './policy.js'
import { cleanDelivery } from './provider.js'

function alive(pid) {
  try { process.kill(pid, 0) } catch (e) { return e.code !== 'ESRCH' }
  return true
}

// This command only reads the provider. Positive identity can recover a
// create/save into the local registry. Absence can never attest to deletion.
export async function reconcile({ db, save }, id, { cli, checkScope, confirm }) {
  const op = db.operations.find((item) => item.id === id)
  if (!op) throw Error('No such operation in this scope.')
  const step = op.steps.at(-1)
  const summary = { id, phase: op.phase, action: op.intent.action, step: step?.kind }
  if (!unresolved(op)) return summary
  if (op.phase !== 'uncertain' && alive(op.pid))
    return { ...summary, next: 'Owner may still be active. Wait for its receipt.' }
  if (step?.status !== 'dispatching') {
    // Only a reservation or a committed receipt remains. Never continue an
    // interrupted build or its cleanup: leave the recorded resources alone.
    if (await confirm?.(`Close interrupted reservation ${id} locally? Leave every recorded resource in place.`) !== true)
      return { ...summary, next: 'Review recorded resources before closing this reservation.' }
    op.phase = 'interrupted'
    op.updated = new Date().toISOString()
    save()
    return { ...summary, phase: op.phase, next: 'Inspect /instabox machines and list.' }
  }
  const { subject, kind } = step
  const report = { ...summary, name: subject.name, resource: subject.id, next: 'Unresolved. Do not retry or remove.' }
  const snapshot = kind === 'save' || kind === 'delete'
  const attached = subject.activeJob ?? subject.lastJob
  const managed = subject.workspace === true && op.intent.workspaceJob && op.intent.workspaceJob === attached
  const coding = !!subject.codingKey && (op.intent.action === 'resume' && op.intent.workspaceJob === attached ||
    op.intent.action === 'coding-reuse' && op.intent.codingKey === subject.codingKey && op.intent.jobId === subject.activeJob &&
    op.intent.lastJob === subject.lastJob && op.intent.deleteAt === subject.deleteAt)
  const manual = subject.warmProject && op.intent.warmProject === subject.warmProject
  const wake = kind === 'resume' && op.intent.target === subject.id && (managed || manual || coding)
  const abandoned = wake && coding && op.intent.action === 'coding-reuse'
  if (abandoned && (!op.approved || op.intent.wake !== true || !subject.activeJob || !subject.lastJob ||
    subject.codingReady !== false || subject.codingHistory?.at(-1) !== subject.lastJob)) return report
  if (wake) {
    const owned = db.machines.filter(m => m.id === subject.id)
    if (owned.length !== 1 || !['workspace', 'warmProject', 'codingKey', 'tag', 'name', 'source', 'deleteAt'].every(k => owned[0][k] === subject[k]) ||
      (owned[0].activeJob ?? owned[0].lastJob) !== attached) return report
  }
  async function observe() {
    const rows = await cli(snapshot ? ['snapshot', 'ls', '--json'] : ['ls', '--json'])
    if (!Array.isArray(rows)) throw Error('Unexpected provider list.')
    const found = rows.filter((r) => r.name === subject.name)
    if (found.length !== 1) return
    const row = found[0]
    if (row.orgId !== db.scope.workspace) return
    if (subject.id && subject.id !== row.id) return
    if (snapshot) {
      if (/^sn_[\w-]{1,120}$/.test(row.id) && row.sourceMachineId === subject.builder && row.status === 'ready')
        return { id: row.id }
    } else if (/^m_[\w-]{1,120}$/.test(row.id) && row.metadata?.piib === subject.tag) {
      const vm = await cli(['get', row.id, '--json'])
      if (vm?.id === row.id && vm.orgId === db.scope.workspace && vm.name === subject.name && vm.metadata?.piib === subject.tag &&
        (subject.role !== 'worker' || vm.snapshot?.id === subject.source)) {
        if (wake) {
          // A lost reply may outlive the entire ten-minute idle window. Two
          // consistent, settled reads can establish current power, not that
          // the old request succeeded. Never issue another wake here.
          const paused = ['paused', 'suspended'].includes(vm.state) && vm.runtime?.ready !== true
          if (vm.error || (!paused && (vm.state !== 'running' || vm.runtime?.ready !== true)) ||
              vm.deleteAt !== subject.deleteAt || !(Date.parse(vm.deleteAt) > Date.now()) ||
              vm.autoSuspendAfterSeconds !== idleSeconds || !await cleanDelivery(cli, db.scope, vm)) return
          return { id: vm.id, deleteAt: vm.deleteAt, paused }
        }
        return { id: vm.id, deleteAt: vm.deleteAt }
      }
    }
  }
  const match = await observe()
  if (!match) return report
  Object.assign(report, { resource: match.id, deleteAt: match.deleteAt })
  if (kind !== 'create' && kind !== 'save' && !wake) return report
  const records = snapshot ? db.snapshots : db.machines
  if (!wake && records.some((item) => item.id === match.id)) return report
  const message = (match.paused ?
    `Record ${subject.name} (${match.id}) as paused in ${JSON.stringify(db.scope)}? The earlier wake is not confirmed. No task, wake or cleanup will be sent.` :
    `Record recovered ${subject.name} (${match.id}) in ${JSON.stringify(db.scope)}? No restart, cleanup or other cloud action.`) +
    (abandoned ? ` Release the undispatched reservation for ${subject.activeJob}; no task was sent.` : '')
  if (await confirm?.(message) !== true) return report
  await checkScope()
  const fresh = await observe()
  if (!fresh || fresh.id !== match.id || fresh.paused !== match.paused) throw Error('Provider identity changed during reconciliation.')
  if (!wake) records.unshift({ ...subject, ...fresh })
  if (abandoned) {
    // A dispatching wake cannot have returned from allocateWorker: the
    // controller has no worker receipt and cannot have uploaded a new job.
    const worker = records.find(m => m.id === match.id)
    if (worker.activeJob !== subject.activeJob || worker.lastJob !== subject.lastJob || worker.codingReady !== false ||
      worker.codingHistory?.at(-1) !== subject.lastJob) return report
    delete worker.activeJob
    worker.codingReady = true
  }
  step.status = match.paused ? 'observed-paused' : 'recovered'
  step.id = fresh.id
  op.phase = 'recovered'
  op.updated = new Date().toISOString()
  save()
  return { ...report, phase: op.phase, next: match.paused ? 'Workspace paused. Wake outcome unknown. No task was submitted.' :
    wake ? 'Workspace running. Inspect the existing session; no task was submitted.' :
    'Review retained machines and expiry; cleanup requires separate approval.' }
}
