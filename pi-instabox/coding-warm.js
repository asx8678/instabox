import { isDeepStrictEqual as equal } from 'node:util'
import { idleSeconds } from './policy.js'
import { waitForPause } from './provider.js'
import { digest } from './storage.js'

function check(ok, message) {
  if (!ok) throw Error(message + ' No replacement requested.')
}

// Count durable reservations, not a mutable history of collected results.
// A record whose key drifted must not silently turn into a first allocation.
export function codingWorker(db, codingKey, item, snapshot) {
  const creates = db.operations.flatMap(op => op.steps.filter(s => s.kind === 'create')
    .map(step => ({ op, step })))
  const ids = new Set(creates.filter(({ step }) => step.subject.codingKey === codingKey).map(({ step }) => step.id))
  for (const op of db.operations) {
    for (const step of op.steps) {
      if (step.kind === 'remove' && step.status === 'confirmed' && step.subject.codingKey === codingKey) ids.delete(step.id)
    }
  }
  const matches = db.machines.filter(m => m.codingKey === codingKey || ids.has(m.id))
  if (!matches.length && !ids.size) return
  check(ids.size === 1 && matches.length === 1 && ids.has(matches[0].id), 'Missing or ambiguous coding worker.')
  const [entry] = matches
  const { id, role, recipe, source, name, tag, lastJob } = entry
  check(entry.codingKey === codingKey && role === 'worker' && recipe === 'fabric' &&
    source === item.id && typeof id === 'string' && /^m_[\w-]{1,120}$/.test(id) &&
    db.machines.filter(m => m.id === id || m.name === name || m.tag === tag).length === 1 &&
    !entry.workspace && !entry.warmProject && !entry.activeJob && lastJob && entry.codingReady === true,
    'Ambiguous, conflicting or unsealed coding worker.')
  const records = creates.filter(({ step }) => step.id === id)
  const { op, step } = records[0] ?? {}
  const request = op?.intent.request
  check(records.length === 1 && op.phase === 'done' && op.approved && op.intent.action === 'run' &&
    op.intent.snapshotId === source && op.intent.imageDigest === item.imageDigest && op.intent.snapshot === snapshot &&
    request?.ttl === 120 && step.status === 'confirmed' && equal(step.args, request.args) &&
    step.requestDigest === digest(JSON.stringify(step.args)) && equal(step.subject, request.entry) &&
    equal(step.subject, { role, recipe, source, name, tag, activeJob: op.intent.jobId, codingKey, codingReady: false }) &&
    Date.parse(entry.deleteAt) >= Date.parse(step.at) + 119 * 60_000 &&
    Date.parse(entry.deleteAt) <= Date.parse(step.observed) + 121 * 60_000,
    'Coding worker creation or promotion evidence changed.')
  const prior = db.operations.filter(o => o.phase === 'done' && o.intent.action === 'coding-reuse' && o.intent.target === id)
  const history = [op.intent.jobId, ...prior.reverse().map(o => o.intent.jobId)]
  check(history.length < 8 && history.at(-1) === lastJob &&
    equal(entry.codingHistory, history) &&
    prior.every((o, i) => o.approved && o.intent.codingKey === codingKey && o.intent.deleteAt === entry.deleteAt &&
      o.intent.lastJob === history[i] && o.intent.imageDigest === item.imageDigest && o.intent.snapshotId === source),
    'Coding worker reservation history conflicts or eight-task limit reached.')
  return { entry, key: request.key, number: prior.length + 2 }
}

export async function reuseCodingWorker(c, worker, job, matchesRestore, checkPromotion) {
  const { entry, key, number } = worker
  const { jobId, preview, codingKey, imageDigest, validate } = job
  const { id, lastJob, deleteAt } = entry
  const asleep = vm => ['paused', 'suspended'].includes(vm.state)
  async function inspect() {
    await c.checkScope()
    const vm = await waitForPause(() => c.lookup(entry), c.signal)
    check(matchesRestore(vm, key) && vm.deleteAt === deleteAt && vm.autoSuspendAfterSeconds === idleSeconds &&
      (asleep(vm) || c.ready(vm)) && await c.clean(vm), 'Coding worker identity, policy, state or access changed.')
    await checkPromotion()
    check(Date.parse(deleteAt) > Date.now() + 50 * 60_000, 'Coding worker has insufficient lifetime.')
    return vm
  }
  const wake = asleep(await inspect())
  await c.approve({ action: 'coding-reuse', target: id, jobId, lastJob, codingKey, imageDigest, deleteAt, wake,
    snapshotId: entry.source, previewDigest: digest(preview) },
    `${preview}\nJob ${jobId}: ${wake ? 'resume and reuse' : 'reuse'} billable coding worker ${id} from ${entry.source} (${imageDigest}), task ${number}/8? Prior job ${lastJob} data and processes may remain. No Secrets or Vault. Idle pause 10m; expiry unchanged at ${deleteAt}. Charges unknown.`)
  const valid = await validate(c.scope)
  check(valid === undefined || valid === true, 'Worker input validation failed.')
  check(asleep(await inspect()) === wake, 'Coding worker state changed during confirmation.')
  entry.activeJob = jobId
  entry.codingReady = false
  c.save() // scoped CAS before wake or handoff; retain lastJob until sealed
  if (wake) {
    const args = ['resume', id, '--no-vault', '--json']
    await c.dispatch('resume', args, entry)
    const result = await c.cli(args, { timeout: 180_000 })
    check(!result?.error && (result?.id === undefined || result.id === id), 'Coding worker resume failed.')
  }
  const vm = await inspect()
  check(c.ready(vm), 'Coding worker not ready.')
  if (wake) c.receipt(id)
  return { entry, vm, scope: c.scope }
}
