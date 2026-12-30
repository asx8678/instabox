import { idleSeconds } from './policy.js'
import { restoreSize } from './promotion.js'

// A manual session is never a managed job. Creation must have passed both
// provider identity checks and local verification before it can be reused.
export function assertWarmOwner(db, entry, project, created = false) {
  if (!project || entry?.warmProject !== project || entry.activeJob || entry.lastJob || entry.workspace ||
      entry.role !== 'worker' || db.machines.filter(m => m.id === entry.id).length !== 1)
    throw Error('Not an unambiguous manual workspace.')
  if (!created && !db.operations.some(op => op.phase === 'done' && op.intent.action === 'warm' &&
      op.intent.target === entry.source && op.steps.some(s => s.kind === 'create' && s.status === 'confirmed' &&
        s.id === entry.id && s.subject.tag === entry.tag && s.subject.warmProject === project)))
    throw Error('Workspace creation was not verified. Inspect /instabox machines before removal.')
}

export function matchesWarm(vm, entry, scope, size) {
  return !!size && vm?.id === entry.id && !vm.error && vm.orgId === scope.workspace && vm.name === entry.name &&
    vm.metadata?.piib === entry.tag && vm.snapshot?.id === entry.source && restoreSize(vm) === size &&
    vm.deleteAt === entry.deleteAt && Date.parse(vm.deleteAt) > Date.now() + 60_000 &&
    vm.autoSuspendAfterSeconds === idleSeconds
}
