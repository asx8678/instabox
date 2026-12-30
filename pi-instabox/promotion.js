import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import * as policy from './policy.js'
import { parseGdpEvidence, plan, scripts } from './recipes.js'
import { digest } from './storage.js'
import { releaseDigest } from './release.js'
import { codingWorker, reuseCodingWorker } from './coding-warm.js'
import { autonomousDelivery, preflightAutonomous } from './autonomous-access.js'

const hash = (value) => digest(JSON.stringify(value))
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function requireFact(ok, reason) {
  if (!ok) throw Error(reason)
}

// The CLI projects spec onto the machine, not necessarily the snapshot. Pin
// the builder's actual size even for an unlocked/default-size snapshot.
export function restoreSize(row) {
  const spec = row.spec === undefined ? row : row.spec
  const cpu = spec?.vcpus, mib = spec?.memMiB
  if (!Number.isSafeInteger(cpu) || !Number.isSafeInteger(mib) || mib % 1024 ||
      cpu < 1 || cpu > 99 || mib < 1024 || mib > 999 * 1024 ||
      (row.vcpus !== undefined && row.vcpus !== cpu) || (row.memMiB !== undefined && row.memMiB !== mib) ||
      [row, spec].some(s => (s.gpus !== undefined && s.gpus !== 0) || s.gpuType)) return
  return `${cpu}x${mib / 1024}`
}

function image(item, { inventoryDigest, probeDigest }) {
  requireFact(sha(inventoryDigest) && sha(probeDigest), 'Missing image inventory or helper digest.')
  const { baseVersion, digest, resolvedDigest, restoreSize, gdp } = item
  return hash({ version: 1, baseVersion, digest, resolvedDigest, restoreSize, gdp, inventoryDigest, probeDigest })
}

function pointer(db, pin, stage) {
  if (pin == null) return
  const matches = db.snapshots.filter(s => s.id === pin.id)
  const [item] = matches
  requireFact(matches.length === 1 && item.stage === stage && item.recipe === 'fabric' &&
    equal(pin, { id: item.id, recipe: 'fabric', digest: item.imageDigest }) && item.imageDigest === image(item, item),
    'Inconsistent Fabric promotion pointer.')
  return item
}

// Never infer provenance from a name, nor execute arbitrary packages from
// the registry. Compare both the immutable save receipt and today's scripts.
function candidate({ db, home, target }) {
  const rows = db.snapshots.filter(s => s.id === target)
  const [item] = rows
  requireFact(rows.length === 1 && item.recipe === 'fabric' &&
    ['saved', 'clone-tested', 'retired', 'promoted'].includes(item.stage), 'Expected one managed Fabric snapshot.')
  const { recipe, digest } = plan(home, 'fabric')
  const [template, pinned] = recipe.base.split('@')
  const base = `${template}@${item.baseVersion}`
  requireFact(typeof item.baseVersion === 'string' && /^[0-9][a-zA-Z0-9._-]{0,48}$/.test(item.baseVersion) &&
    (!pinned || pinned === item.baseVersion) && item.digest === digest && item.resolvedDigest === hash({ digest, base }) &&
    equal(item.spec, JSON.parse(JSON.stringify({ ...recipe, base }))) && policy.canPublish(item.checks),
    'Saved Fabric specification, checks or scripts changed. Rebuild the image.')
  const saves = db.operations.flatMap(op => op.steps.filter(s => s.kind === 'save' && s.id === target)
    .map(step => ({ step, op })))
  const { step, op } = saves[0] ?? {}
  const { id, stage, imageDigest, inventoryDigest, probeDigest, ...record } = item
  requireFact(saves.length === 1 && op.approved && op.intent.action === 'build' && op.intent.target === 'fabric' &&
    op.intent.digest === digest && op.intent.resolvedDigest === item.resolvedDigest &&
    op.steps[0].kind === 'create' && op.steps[0].status === 'confirmed' && op.steps[0].id === item.builder &&
    op.steps[0].subject.source === base && op.steps[0].subject.role === 'builder' &&
    item.name === 'piib-fabric-' + digest.slice(0, 8) + '-' + op.steps[0].subject.tag.slice(0, 10) &&
    typeof item.builder === 'string' && /^m_[\w-]{1,120}$/.test(item.builder) &&
    ['confirmed', 'recovered'].includes(step.status) && equal(step.subject, { ...record, stage: 'saved' }) &&
    equal(step.args, ['snapshot', 'save', item.builder, '--name', item.name, '--json']) &&
    step.requestDigest === hash(step.args), 'Missing or inconsistent Fabric save receipt.')
  requireFact(typeof item.restoreSize === 'string' && /^[1-9]\d?x[1-9]\d{0,2}$/.test(item.restoreSize) &&
    (!recipe.size || item.restoreSize === recipe.size), 'Rebuild to pin the actual builder size.')
  const gdp = parseGdpEvidence(`PIIB_GDP ${JSON.stringify(item.gdp)}\nPIIB_VERIFIED\n`, recipe.gdpWired)
  requireFact(gdp.skill.source !== 'unknown', 'A pinned GDP skill source is required.')
  requireFact(stage === 'saved' ? [imageDigest, inventoryDigest, probeDigest].every(v => v === undefined) :
    imageDigest === image(item, item), 'Inconsistent image evidence.')
  requireFact(!db.machines.some(m => m.id === item.builder || (m.role === 'clone' && m.source === target)),
    'Builder or clone cleanup remains outstanding. Inspect /instabox machines.')
  return item
}

function baseMatches(row, item) {
  return row.template === undefined || (row.template?.id === item.spec.base.split('@')[0] &&
    row.template.version === item.baseVersion)
}

// Freeze provider constraints across both approval windows. The CLI can
// omit false sizeLocked; requesting and checking the source size covers both.
async function observe(c, item) {
  await c.checkScope()
  const matches = (await c.snapshots()).filter(s => s.id === item.id || s.name === item.name)
  const [s] = matches
  requireFact(matches.length === 1 && !s.error && c.sameSnapshot(item, s) && s.orgId === c.scope.workspace &&
    s.status === 'ready' && baseMatches(s, item), 'Missing, ambiguous or changed snapshot identity.')
  requireFact((s.sizeLocked === undefined || typeof s.sizeLocked === 'boolean') &&
    ((s.spec === undefined && s.vcpus === undefined && s.memMiB === undefined) || restoreSize(s) === item.restoreSize),
    'Invalid snapshot size constraints.')
  await c.checkScope()
  c.signal?.throwIfAborted()
  return hash([s.sizeLocked, s.spec, s.vcpus, s.memMiB, s.template, s.sourceSnapshotSeq])
}

async function unchanged(c, item, expected) {
  return await observe(c, item) === expected && candidate(c) === item
}

export function confirmLifetime(entry, request, start) {
  const expiry = Date.parse(entry.deleteAt), lifetime = request.ttl * 60_000
  requireFact(typeof entry.deleteAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(entry.deleteAt) &&
    expiry >= start + lifetime - 60_000 && expiry <= Date.now() + lifetime + 60_000,
    'Unconfirmed requested machine expiry.')
  return expiry
}

function matchesRestore(c, item, row, key) {
  return row.snapshot?.id === item.id && baseMatches(row, item) &&
      (row.snapshot.name === undefined || row.snapshot.name === item.name) &&
      (row.snapshot.sourceMachineId === undefined || row.snapshot.sourceMachineId === item.builder) &&
      (row.snapshot.orgId === undefined || row.snapshot.orgId === c.scope.workspace) &&
      (row.idempotencyKey === undefined || row.idempotencyKey === key) &&
      restoreSize(row) === item.restoreSize
}

async function restored(c, item, { entry, vm }, request, start) {
  const expiry = confirmLifetime(entry, request, start)
  await c.checkScope()
  const live = await c.lookup(entry)
  if (entry.workspace || entry.codingKey) requireFact(live.autoSuspendAfterSeconds === policy.idleSeconds &&
    (vm.autoSuspendAfterSeconds === undefined || vm.autoSuspendAfterSeconds === policy.idleSeconds),
    'InstaBox did not confirm a ten-minute auto-suspend policy. No workspace started.')
  const delivery = entry.autonomous === true ? row => autonomousDelivery(c.cli, c.scope, row, entry.accessPin) : c.clean
  for (const row of [vm, live]) {
    requireFact(matchesRestore(c, item, row, request.key) && c.ready(row) && row.deleteAt === entry.deleteAt &&
      expiry > Date.now() && await delivery(row) === true, 'Unconfirmed restore, size, readiness, expiry or account delivery.')
  }
  await c.checkScope()
  c.signal?.throwIfAborted()
  return live
}

async function execute(c, id, script) {
  await c.checkScope()
  const out = await c.cli(['exec', id, '--timeout', '600', '--stdin', '--json', '--', 'bash', '-se'],
    { input: script + '\n', timeout: 630_000 })
  requireFact(out?.exitCode === 0 && !out.error && out.timedOut === false && out.truncated === false &&
    [undefined, null, ''].includes(out.signal) && [undefined, false].includes(out.oomKilled) &&
    (out.machineId === undefined || out.machineId === id) && typeof out.stdout === 'string',
    'Incomplete or failed clone verification.')
  return out.stdout
}

export async function promote(c) {
  const { db, target, approve } = c
  const item = candidate(c)
  const current = pointer(db, db.promoted, 'promoted')
  pointer(db, db.previousPromoted, 'retired')
  requireFact(item !== current && (current || !db.previousPromoted) &&
    !db.snapshots.some(s => s.stage === 'promoted' && s !== current), 'Already promoted or inconsistent promotion history.')
  requireFact(typeof policy.canActivateImage === 'function', 'Image activation policy unavailable.')
  const { cloneProbeScript, parseCloneProbe } = await import('./clone-probe.js')
  const nonce = randomBytes(16).toString('hex')
  const probe = cloneProbeScript(item.spec, nonce)
  const probeDigest = digest(probe.replace(nonce, '0'.repeat(32)))
  const snapshot = await observe(c, item)
  const request = c.allocation('clone', 'fabric', target, 60, item.restoreSize)
  const confirmed = await approve(
    { action: 'clone-test', target, request, snapshot, resolvedDigest: item.resolvedDigest, probeDigest },
    `Restore ${item.name} (${target}, ${item.spec.base}) on one billable ${item.restoreSize} clone (${request.entry.name}, 60 minutes) without Secrets or Vault, test its isolated systemd service via sudo and Fabric loopback, then delete the clone even on failure? Charges unknown. This does not promote the image.`
  )
  requireFact(await unchanged(c, item, snapshot), 'Snapshot changed during clone approval.')
  const start = Date.now(), clone = await c.create(request)
  const { id } = clone.entry
  let inventoryDigest, cleaned, rechecked
  try {
    await restored(c, item, clone, request, start)
    c.progress('Verifying restored Fabric image on ' + id)
    const stdout = await execute(c, id, scripts(item.spec).verify)
    requireFact(equal(parseGdpEvidence(stdout, item.spec.gdpWired), item.gdp), 'Pinned GDP skill or checks changed.')
    const isolation = await execute(c, id,
      'exec sudo -n -- /opt/pi-instabox/runtime/node_modules/.bin/node /opt/pi-instabox/app/remote/entry.mjs diagnose')
    requireFact(isolation === JSON.stringify({ isolated: releaseDigest() }) + '\n', 'Restored runtime isolation check failed.')
    const result = parseCloneProbe(await execute(c, id, probe), item.spec, nonce)
    inventoryDigest = result.inventoryDigest
    rechecked = await restored(c, item, clone, request, start)
  } finally {
    try { cleaned = (await c.removeVM(clone.entry, confirmed, true)).removed === id }
    catch (err) { throw Error(`Clone cleanup unconfirmed for ${id}. ${err.message}`) }
  }
  requireFact(cleaned && await unchanged(c, item, snapshot), 'Cleanup or snapshot identity is unconfirmed.')
  const imageDigest = image(item, { inventoryDigest, probeDigest })
  requireFact(!item.imageDigest || item.imageDigest === imageDigest, 'Clone inventory or helper evidence changed.')
  Object.assign(item, { imageDigest, inventoryDigest, probeDigest })
  if (db.previousPromoted?.id !== target) item.stage = 'clone-tested'
  c.finish(true) // persist the tested candidate, not a move of either pointer

  const promoted = { id: target, recipe: 'fabric', digest: imageDigest }
  const previousPromoted = db.promoted ?? null
  const approved = await approve(
    { action: 'promote', target, promoted, previousPromoted, snapshot, clone: id },
    `Promote Fabric ${item.name} (${target}) for future jobs? Clone ${id} removed. Previous: ${previousPromoted?.id ?? 'none'}. No production approval.\nImage: ${imageDigest}`
  )
  const stable = await unchanged(c, item, snapshot) && cloneProbeScript(item.spec, nonce) === probe
  requireFact(policy.canActivateImage({
    restored: rechecked.id === id, verified: sha(inventoryDigest), cleaned, approved, unchanged: stable,
  }) === true, 'Promotion prerequisites changed.')
  // The enclosing finish() commits both pointer and stage changes in one scoped CAS.
  if (current) current.stage = 'retired'
  item.stage = 'promoted'
  Object.assign(db, { promoted, previousPromoted })
  return { snapshot: target, imageDigest, promoted, previousPromoted }
}

export async function reserveWorker(c, job) {
  const { jobId, imageDigest, preview, validate, workspace, codingKey, autonomous = false } = job
  requireFact(typeof autonomous === 'boolean' && (!autonomous || (!workspace && codingKey === undefined &&
    (job.warm === undefined || job.warm === false))), 'Invalid autonomous reservation.')
  requireFact(codingKey === undefined || (!workspace && sha(codingKey)), 'Invalid coding reservation.')
  const { db, target, scope } = c
  const item = candidate(c)
  requireFact(pointer(db, db.promoted, 'promoted') === item && item.imageDigest === imageDigest,
    'Job requires the exact current promoted snapshot and digest.')
  requireFact(!db.machines.some(m => m.activeJob === jobId) && !db.operations.some(op => op.intent.jobId === jobId),
    'This job already has a reservation. Reconcile instead of retrying.')
  const snapshot = await observe(c, item)
  const checkPromotion = async () => {
    requireFact(await unchanged(c, item, snapshot) && pointer(db, db.promoted, 'promoted') === item &&
      item.imageDigest === imageDigest, 'Snapshot changed during worker approval.')
  }
  if (codingKey) {
    const worker = codingWorker(db, codingKey, item, snapshot)
    if (worker) return reuseCodingWorker(c, worker, job, (row, key) => matchesRestore(c, item, row, key), checkPromotion)
  }
  const request = c.allocation('worker', 'fabric', target, 120, item.restoreSize)
  request.entry.activeJob = jobId
  if (autonomous) {
    request.entry.autonomous = true
    request.entry.accessPin = await preflightAutonomous(c.cli, scope)
  }
  if (workspace) request.entry.workspace = true
  if (codingKey) Object.assign(request.entry, { codingKey, codingReady: false })
  await c.approve(
    { action: workspace ? 'workspace' : 'run', jobId, snapshotId: target, imageDigest, snapshot, request, previewDigest: digest(preview) },
    `${preview}\nJob ${jobId}: create one billable ${item.restoreSize} worker (${request.entry.name}) from ${target} (${imageDigest}) for 120 minutes? ${autonomous ? 'Autonomous: only PIIB_DEEPSEEK via provider proxy restricted to api.deepseek.com. No Vault.' : 'No Secrets or Vault.'} Charges unknown. Provider expiry erases all files. Early removal requires separate approval.${codingKey ? '\nWarm coding worker: idle pause after 10m. Prior task data may remain for later separately approved reuse (eight tasks maximum).' : ''}`
  )
  const valid = await validate(scope)
  requireFact(valid === undefined || valid === true, 'Worker input validation failed.')
  await checkPromotion()
  if (autonomous) requireFact(await preflightAutonomous(c.cli, scope) === request.entry.accessPin,
    'Provider identity or version changed after approval. No worker created.')
  const start = Date.now(), worker = await c.create(request)
  try {
    const vm = await restored(c, item, worker, request, start)
    if (codingKey) {
      await checkPromotion()
      requireFact(Date.parse(vm.deleteAt) > Date.now() + 50 * 60_000, 'Coding worker has insufficient lifetime.')
    }
    return { entry: worker.entry, vm, scope }
  } catch (err) {
    throw Error(`${err.message} Worker ${worker.entry.id} retained for ${jobId}; charges may continue.`)
  }
}
