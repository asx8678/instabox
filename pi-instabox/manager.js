import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { openRegistry, operation, scopeKey, unresolved } from './registry.js'
import { reconcile } from './reconcile.js'
import { digest as sha256 } from './storage.js'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { initRecipe, nameOf, parseGdpEvidence, plan, recipeNames, scripts } from './recipes.js'
import { cleanDelivery, createProvider, waitForPause } from './provider.js'
import { canPublish, canDelete, idleSeconds } from './policy.js'
import { confirmLifetime, promote, restoreSize, reserveWorker } from './promotion.js'
import { assertWarmOwner, matchesWarm } from './warm.js'

export const actions = [
  'help',
  'recipes',
  'init',
  'plan',
  'build',
  'promote',
  'list',
  'check',
  'launch',
  'warm',
  'machines',
  'pause',
  'resume',
  'remove',
  'delete',
  'reconcile',
  'doctor',
]
export const help = `/instabox recipes  ·  list built-in and personal recipes
/instabox init NAME [pi|fabric]  ·  copy an editable recipe
/instabox plan NAME  ·  preview locally
/instabox build NAME  ·  save a new verified snapshot
/instabox promote sn_ID  ·  approve a billable disposable Fabric clone and separately promote by ID
/instabox list  ·  list managed snapshots
/instabox check NAME  ·  compare recipe with saved versions
/instabox launch NAME|sn_ID [MINUTES]  ·  temporary VM, default 60
/instabox warm sn_ID  ·  open or resume a manual project VM, 10m idle pause, 2h expiry
/instabox machines  ·  list managed VMs
/instabox pause|resume|remove m_ID  ·  manage one VM
/instabox delete sn_ID  ·  delete one saved version
/instabox doctor NAME  ·  preview a local pilot profile and blockers (offline only)
/instabox reconcile op_ID  ·  inspect a provider operation; never retry
Cloud changes need interactive approval. VM expiry erases its files.`

const vmID = /^m_[A-Za-z0-9_-]{1,120}$/
const snapID = /^sn_[A-Za-z0-9_-]{1,120}$/
const token = () => randomBytes(8).toString('hex')
const assert = (ok, message) => {
  if (!ok) throw Error(message)
}
const sameVM = (item, vm) => vm?.id === item.id && vm.name === item.name && vm.metadata?.piib === item.tag
const sameSnapshot = (item, snap) =>
  snap?.id === item.id &&
  snap.name === item.name &&
  typeof item.builder === 'string' && snap.sourceMachineId === item.builder
const ready = (vm) => vm?.state === 'running' && vm.runtime?.ready === true
const future = (vm) => typeof vm.deleteAt === 'string' && Date.parse(vm.deleteAt) > Date.now()

export async function manage(request, options = {}) {
  return manager(request, options)
}

// Only the job controller can supply this third argument. No job allocation
// mode, validation hook or activeJob flag is accepted from command/tool input.
export async function allocateWorker({ home, run, confirm, signal, progress, jobId, snapshotId, imageDigest, preview, validate, workspace = false, codingKey, autonomous = false, warm = false }) {
  assert(typeof home === 'string' && home && typeof run === 'function' &&
    typeof jobId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(jobId) &&
    typeof snapshotId === 'string' && snapID.test(snapshotId) &&
    typeof imageDigest === 'string' && /^[a-f0-9]{64}$/.test(imageDigest) &&
    typeof preview === 'string' && preview.trim() && typeof workspace === 'boolean' &&
    typeof autonomous === 'boolean' && (!autonomous || (!workspace && codingKey === undefined && warm === false)) &&
    (codingKey === undefined || (!workspace && typeof codingKey === 'string' && /^[a-f0-9]{64}$/.test(codingKey))) &&
    typeof validate === 'function', 'Invalid worker reservation.')
  return manager({ action: 'launch', target: snapshotId }, { home, run, confirm, signal, progress },
    { jobId, imageDigest, preview, validate, workspace, codingKey, autonomous })
}

async function manager(request, options, job) {
  const {
    home = process.env.PI_INSTABOX_HOME ||
      join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'instabox'),
    run = createProvider(),
    confirm,
    signal,
    progress = () => {},
  } = options
  const { action, target, preset } = request
  const warm = action === 'warm'
  const minutes = warm ? 120 : request.minutes === undefined ? 60 : request.minutes
  signal?.throwIfAborted()
  assert(actions.includes(action), help)
  const noTarget = ['help', 'recipes', 'list', 'machines'].includes(action)
  assert(
    (noTarget ? target === undefined : typeof target === 'string' && target.length > 0) &&
      (action === 'launch' || request.minutes === undefined) &&
      (action === 'init' || preset === undefined),
    help
  )
  if (warm) assert(snapID.test(target) && typeof options.repo === 'string' && options.repo,
    'Use warm sn_ID from the project that owns this manual workspace.')
  const warmProject = warm && sha256(realpathSync(options.repo))
  if (action === 'promote') assert(snapID.test(target), 'Use the exact sn_ ID to promote a saved Fabric image.')
  if (action === 'help') return { help }
  if (action === 'recipes') return { recipes: recipeNames(home) }
  if (action === 'plan')
    return {
      ...plan(home, target),
      builderMinutes: 60,
      cleanup: 'Keep the builder if saving is ambiguous; otherwise request removal. Keep saved versions.',
    }
  if (action === 'init') return initRecipe(home, target, preset)
  if (action === 'doctor') {
    const { loadProfile, previewProfile } = await import('./profiles.js')
    return previewProfile(loadProfile(home, target))
  }
  const readOnly = ['list', 'check', 'machines', 'reconcile'].includes(action)
  if (!readOnly) assert(typeof confirm === 'function', 'Cloud changes require interactive Pi confirmation.')
  assert(typeof run.scope === 'function', 'Provider scope could not be verified.')
  const scope = Object.freeze({ ...await run.scope({ signal }) })
  const registry = await openRegistry(home, scope, confirm)
  const { db } = registry
  async function checkScope(cleanup = false) {
    const observed = await run.scope({ signal: cleanup ? undefined : signal })
    assert(scopeKey(scope) === scopeKey(observed), 'InstaBox scope changed. No action taken.')
  }
  const cli = (args, extra) => run(args, { signal, ...extra })
  if (action === 'reconcile') return reconcile(registry, target, { cli, checkScope, confirm })
  const clean = vm => cleanDelivery(cli, scope, vm)
  const snapshots = async () => {
    const rows = await cli(['snapshot', 'ls', '--json'])
    assert(Array.isArray(rows), 'Unexpected InstaBox snapshot list.')
    return rows
  }
  const lookup = async (entry, ignoreCancellation = false) => {
    const vm = await cli(['get', entry.id, '--json'], ignoreCancellation ? { signal: undefined } : {})
    assert(sameVM(entry, vm) && !vm.error && vm.orgId === scope.workspace, 'Machine identity differs from its local record. No action taken.')
    return vm
  }
  if (action === 'list' || action === 'check') {
    const wanted = action === 'check' ? plan(home, target) : undefined
    const items = db.snapshots.filter((i) => !wanted || i.recipe === wanted.name)
    const live = items.length ? await snapshots() : []
    const rows = items.map((i) => {
      const s = live.find((s) => s.id === i.id)
      let current
      try {
        current = plan(home, i.recipe).digest === i.digest
      } catch {
        current = false
      }
      const status = !s
        ? 'missing'
        : !sameSnapshot(i, s) || s.orgId !== scope.workspace
          ? 'mismatch'
          : s.status !== 'ready'
            ? 'unavailable'
            : current
              ? 'current'
              : 'stale'
      return { recipe: i.recipe, id: i.id, name: i.name, saved: i.at, status, baseVersion: i.baseVersion,
        stage: i.stage, imageDigest: i.imageDigest }
    })
    return {
      snapshots: rows,
      promoted: db.promoted ?? null,
      previousPromoted: db.previousPromoted ?? null,
      ...(wanted ? { recipe: wanted.name, current: rows.some((s) => s.status === 'current') } : {}),
    }
  }
  if (action === 'machines') {
    const vms = db.machines.length ? await cli(['ls', '--json']) : []
    assert(Array.isArray(vms), 'Unexpected InstaBox machine list.')
    return {
      unresolved: db.operations.filter(unresolved).map(({ id, phase }) => ({ id, phase })),
      machines: db.machines.map((i) => {
        const vm = vms.find((v) => v.id === i.id)
        return {
          id: i.id,
          name: i.name,
          role: i.role,
          recipe: i.recipe,
          state: !vm ? 'missing' : sameVM(i, vm) && vm.orgId === scope.workspace ? vm.state : 'mismatch',
          deleteAt: vm?.deleteAt || i.deleteAt,
        }
      }),
    }
  }
  const { approve, dispatch, receipt, finish } = operation(registry, { confirm, signal, checkScope })
  function allocation(role, recipe, source, ttl, size) {
    const [vcpus, gib] = size?.split('x') || []
    const spec = size ? ['--vcpus', vcpus, '--mem-mib', String(Number(gib) * 1024)] : []
    const tag = token(), name = 'piib-' + role + '-' + tag.slice(0, 10)
    const key = 'piib-' + token() + token()
    const access = role === 'worker' && job?.autonomous === true
      ? ['--secrets', 'PIIB_DEEPSEEK', '--no-vault', '--allow-domain', 'api.deepseek.com']
      : ['--secrets', 'none', '--no-vault']
    const args = [
      'create', '--org', scope.workspace, '--name', name, role === 'builder' ? '--template' : '--snapshot',
      source, ...spec, ...(job?.workspace || job?.codingKey || warm ? ['--auto-suspend', idleSeconds / 60 + 'm'] : []),
      '--meta', 'piib=' + tag, ...access, '--ready-timeout', '2m',
      '--delete-after', ttl + 'm', '--idempotency-key', key, '--json',
    ]
    return { args, entry: { role, recipe, source, name, tag, ...(warm && { warmProject }) }, ttl, key }
  }
  async function create({ args, entry, ttl }) {
    const { name, tag } = entry
    progress('Creating ' + name)
    await dispatch('create', args, entry)
    let vm
    try {
      vm = await cli(args, { timeout: 180_000 })
      assert(typeof vm?.id === 'string' && vmID.test(vm.id) && !vm.error && vm.name === name &&
        vm.metadata?.piib === tag && vm.orgId === scope.workspace &&
        !db.machines.some((v) => v.id === vm.id) &&
        (!(entry.activeJob || entry.role === 'clone') ||
          !db.operations.some((op) => op.steps.some((s) => s.kind === 'create' && s.id === vm.id))),
        'Unexpected machine identity.')
    } catch (err) {
      throw Error(`${err.message} Check InstaBox for ${name} before retrying. Requested expiry ${ttl}m.`)
    }
    const machine = { ...entry, id: vm.id, deleteAt: vm.deleteAt }
    db.machines.unshift(machine)
    receipt(machine.id)
    return { entry: machine, vm }
  }
  async function removeVM(entry, confirmed, cleanup = false) {
    assert(!entry.activeJob && db.machines.filter((v) => v.id === entry.id).length === 1,
      'Cannot remove an active or ambiguous machine.')
    const live = await lookup(entry, cleanup)
    assert(canDelete({ owned: db.machines.includes(entry), matches: sameVM(entry, live), confirmed }),
      'Refusing machine deletion.')
    const args = ['rm', entry.id, '--yes', '--json']
    await dispatch('remove', args, entry, cleanup)
    const result = await cli(args, cleanup ? { signal: undefined } : {})
    const matches = result?.id === entry.id && !result.error &&
      (result.orgId === undefined || result.orgId === scope.workspace) &&
      (result.machineId === undefined || result.machineId === entry.id) &&
      (result.metadata === undefined || result.metadata?.piib === entry.tag) &&
      (result.name === undefined || result.name === entry.name)
    if (matches && result.deleted === false) receipt(entry.id, 'not-removed')
    assert(matches && result.deleted === true, 'InstaBox did not confirm removal. Check ' + entry.id)
    db.machines = db.machines.filter((m) => m.id !== entry.id)
    receipt(entry.id)
    return { removed: entry.id }
  }

  async function build() {
    const { name, recipe, digest } = plan(home, target)
    const [template, pinned] = recipe.base.split('@')
    let version = pinned
    if (!pinned) {
      const { templates: rows } = await cli(['templates', '--org', scope.workspace, '--json'])
      const matches = Array.isArray(rows) && rows.filter((row) => row.id === template)
      assert(matches.length === 1 && matches[0].creatable === true && typeof matches[0].version === 'string' &&
        /^[0-9][a-zA-Z0-9._-]{0,48}$/.test(matches[0].version), 'Could not resolve a unique creatable base version.')
      version = matches[0].version
    }
    const base = template + '@' + version
    const resolvedDigest = sha256(JSON.stringify({ digest, base }))
    const matchesBase = (vm) => vm.template?.id === template && vm.template.version === version
    const request = allocation('builder', name, base, 60, recipe.size)
    const confirmed = await approve(
      { action, target, digest, resolvedDigest, request },
      `Build ${name} from ${base} on one billable VM (${request.entry.name}) and delete it after a conclusive save or pre-save failure? Ambiguous saves retain the builder until reconciliation or expiry (60 minutes). Snapshots may incur storage charges.${recipe.fabric ? '\nInstall root-owned control helpers in /opt/pi-instabox via sudo on the disposable builder only; no local install.' : ''}\n${JSON.stringify(recipe)}\nResolved recipe: ${resolvedDigest}`
    )
    assert(plan(home, target).digest === digest, 'Recipe changed during confirmation.')
    const { entry: b } = await create(request)
    const snapshotName = 'piib-' + name + '-' + digest.slice(0, 8) + '-' + b.tag.slice(0, 10)
    let result,
      failure,
      saving = false
    try {
      const live = await lookup(b)
      assert(matchesBase(live), 'Restored builder base does not match the approved version.')
      assert(future(live), 'InstaBox did not return a builder expiry.')
      assert(ready(live) && await clean(live), 'Builder unavailable or unexpected account delivery.')
      const { install, verify } = scripts(recipe)
      const checks = []
      let gdp
      for (const [stage, script, marker] of [
        ['Installing', install, 'PIIB_INSTALLED'],
        ['Verifying', verify, 'PIIB_VERIFIED'],
      ]) {
        progress(stage + ' ' + name + ' on ' + b.id)
        await checkScope()
        const exec = await cli(
          ['exec', b.id, '--timeout', '600', '--stdin', '--json', '--', 'bash', '-se'],
          { input: script + '\n', timeout: 630_000 }
        )
        const passed =
          exec.exitCode === 0 &&
          exec.timedOut === false &&
          exec.truncated === false &&
          !exec.signal &&
          !exec.oomKilled &&
          exec.stdout?.trim().split('\n').at(-1) === marker
        checks.push(passed)
        assert(passed, stage + ' failed or returned incomplete evidence.')
        if (recipe.gdpWired && stage === 'Verifying') gdp = parseGdpEvidence(exec.stdout, recipe.gdpWired)
      }
      const after = await lookup(b)
      const evidence = {
        managed: sameVM(b, after) && matchesBase(after),
        clean: await clean(after),
        verified: checks.length === 2 && checks.every(Boolean),
        ready: ready(after) && future(after),
      }
      assert(canPublish(evidence), 'Snapshot prerequisites failed.')
      progress('Saving snapshot ' + snapshotName)
      const record = {
        name: snapshotName, recipe: name, digest, builder: b.id, at: new Date().toISOString(),
        baseVersion: version, resolvedDigest, spec: { ...recipe, base }, checks: evidence, gdp, stage: 'saved',
        restoreSize: restoreSize(after),
      }
      const args = ['snapshot', 'save', b.id, '--name', snapshotName, '--json']
      await dispatch('save', args, record)
      saving = true
      const snap = await cli(args, { timeout: 1_200_000 })
      assert(snapID.test(snap?.id) && snap.name === snapshotName && snap.status === 'ready' &&
        snap.sourceMachineId === b.id && snap.orgId === scope.workspace && !db.snapshots.some((s) => s.id === snap.id),
        'Snapshot identity or status could not be verified.')
      db.snapshots.unshift({ ...record, id: snap.id })
      receipt(snap.id)
      saving = false
      result = { snapshot: snap.id, name: record.name, recipe: name, digest, status: 'ready' }
    } catch (err) {
      failure =
        err.message + (saving ? ' Check InstaBox for snapshot ' + snapshotName + ' before retrying.' : '')
    } finally {
      if (saving) failure += ` Builder ${b.id} retained; provider expiry ${b.deleteAt || 'unknown'}.`
      else {
        try {
          await removeVM(b, confirmed, true)
        } catch (err) {
          const warning = 'Builder cleanup unconfirmed for ' + b.id + '. ' + err.message
          if (result) result.warning = warning
          else failure += ' ' + warning
        }
      }
    }
    if (failure) throw Error(failure)
    return result
  }

  // The manual Pi Fabric route never stages a repo, starts Main or acquires
  // a managed job lease. Only this checkout and exact snapshot can reuse it.
  async function manualWorkspace(entry, size, created = false) {
    assert(!db.machines.some(m => m.id === entry.id && 'autonomous' in m), 'Not a manual workspace.')
    assertWarmOwner(db, entry, warmProject, created)
    const inspect = async () => {
      await checkScope()
      assert(sha256(realpathSync(options.repo)) === warmProject, 'Workspace project changed.')
      const vm = await waitForPause(() => lookup(entry), signal)
      assert(entry.source === target && matchesWarm(vm, entry, scope, size) && await clean(vm),
        'Workspace expiry, snapshot, idle policy or access changed. No replacement created.')
      return vm
    }
    let vm = await inspect(), resumed = false
    const asleep = state => ['paused', 'suspended'].includes(state)
    if (!created && asleep(vm.state)) {
      await approve({ action: 'resume', target: entry.id, warmProject },
        `Resume billable manual workspace ${entry.id} from ${target} with its existing files? Expiry remains ${entry.deleteAt}. No Vault.`)
      assert(asleep((await inspect()).state), 'Workspace changed during confirmation.')
      const args = ['resume', entry.id, '--no-vault', '--json']
      await dispatch('resume', args, entry)
      await cli(args, { timeout: 180_000 })
      vm = await inspect()
      resumed = true
    }
    assert(ready(vm), 'Manual workspace not ready. No restart or replacement attempted.')
    if (resumed) receipt(entry.id)
    return { machine: entry.id, snapshot: target, connect: 'instabox ssh ' + entry.id, deleteAt: entry.deleteAt,
      workspace: created ? 'created' : resumed ? 'resumed' : 'reused', idleMinutes: idleSeconds / 60 }
  }

  async function manageSnapshot() {
    assert(
      Number.isInteger(minutes) && minutes >= 10 && minutes <= 1440,
      'Use a lifetime of 10–1440 minutes.'
    )
    const byID = snapID.test(target)
    if (action === 'delete') assert(byID, 'Use the exact sn_ ID to delete a saved version.')
    const wanted = byID ? undefined : plan(home, nameOf(target))
    const item = db.snapshots.find((i) =>
      byID ? i.id === target : i.recipe === target && i.digest === wanted.digest
    )
    assert(
      item && snapID.test(item.id),
      'No matching saved version. Check /instabox list or build the recipe.'
    )
    const size = warm ? item.restoreSize : item.spec?.size
    const validSize = typeof size === 'string' && /^[1-9]\d?x[1-9]\d{0,2}$/.test(size)
    if (warm) {
      assert(validSize, 'Missing actual builder size for this image. Use a new build for warm reuse.')
      const pending = db.operations.find(unresolved)
      assert(!pending, `Unconfirmed operation. Use /instabox reconcile ${pending?.id}.`)
      const existing = db.machines.filter(m => m.warmProject === warmProject && m.source === item.id &&
        !(Date.parse(m.deleteAt) <= Date.now()))
      assert(existing.length < 2, 'Ambiguous manual workspaces. Inspect /instabox machines.')
      if (existing.length) return manualWorkspace(existing[0], size)
    }
    if (action === 'launch' || warm) {
      assert(item.spec && ((!warm && size === undefined) || validSize), 'Invalid saved VM size.')
    }
    async function checkReferences() {
      const { profilePins } = await import('./profiles.js')
      assert(!item.pinned && !item.activeJobs?.length && item.stage !== 'promoted' &&
        ![db.promoted, db.previousPromoted].some((pin) => pin?.id === item.id) &&
        !db.machines.some((vm) => vm.source === item.id && vm.activeJob) && !profilePins(home, item.id),
        'Cannot delete a pinned or active snapshot.')
    }
    if (action === 'delete') await checkReferences()
    const request = action !== 'delete' ? allocation('worker', item.recipe, item.id, minutes, size) : undefined
    const confirmed = await approve(
      { action, target, snapshotId: item.id, request },
      action === 'delete'
        ? 'Permanently delete snapshot ' + item.name + ' (' + item.id + ')?'
        : `${warm ? 'New manual workspace with a 10-minute idle pause. ' : ''}Launch one billable VM (${size || 'provider size'}) from ${item.name} (${item.id})? All VM data is deleted after ${minutes} minutes, even while paused.`
    )
    const snap = (await snapshots()).find((v) => v.id === item.id)
    const matches = sameSnapshot(item, snap) && snap.orgId === scope.workspace
    assert(matches, 'Saved snapshot missing or identity changed.')
    if (action === 'delete') {
      assert(
        canDelete({ owned: db.snapshots.includes(item), matches, confirmed }),
        'Refusing snapshot deletion.'
      )
      await checkReferences()
      const args = ['snapshot', 'rm', item.id, '--yes', '--json']
      await dispatch('delete', args, item)
      const out = await cli(args)
      assert(out.deleted === true && out.id === item.id, 'Snapshot removal unconfirmed. Check InstaBox.')
      db.snapshots = db.snapshots.filter((s) => s.id !== item.id)
      receipt(item.id)
      return { deleted: item.id }
    }
    assert(snap.status === 'ready', 'The selected snapshot is unavailable.')
    if (wanted) assert(plan(home, target).digest === wanted.digest, 'Recipe changed during confirmation.')
    const start = Date.now(), { entry: worker } = await create(request)
    try {
      if (warm) {
        confirmLifetime(worker, request, start)
        return await manualWorkspace(worker, size, true)
      }
      const vm = await lookup(worker)
      assert(
        ready(vm) && vm.snapshot?.id === item.id && await clean(vm),
        'Worker is not ready, has unexpected account delivery or has a different snapshot.'
      )
      assert(future(vm), 'InstaBox did not return a worker expiry.')
      return {
        machine: vm.id,
        snapshot: item.id,
        connect: 'instabox ssh ' + vm.id,
        deleteAt: vm.deleteAt,
        expiryMinutes: minutes,
      }
    } catch (err) {
      throw Error(
        err.message +
          ' Worker ' +
          worker.id +
          ' may be billable. Verify it in InstaBox or use /instabox remove ' +
          worker.id +
          '.'
      )
    }
  }

  async function manageMachine() {
    const entry = db.machines.find((v) => v.id === target)
    assert(vmID.test(target) && entry, 'Use a machine ID created by this extension.')
    assert(!db.machines.some(m => m.id === target && m.activeJob), 'Cannot change a machine during an active job.')
    assert(action !== 'resume' || !db.machines.some(m => m.id === target && 'autonomous' in m),
      'Autonomous workers cannot be resumed manually.')
    assert(action !== 'resume' || !db.machines.some(m => m.id === target && 'codingKey' in m),
      'Coding workers may only wake for an approved coding reservation.')
    assert(!entry.warmProject || action !== 'resume', `Use /instabox warm ${entry.source} in the original project.`)
    assert(!entry.workspace || action !== 'resume', `Use /instabox resume ${entry.lastJob} for workspace retrieval.`)
    const confirmed = await approve(
      { action, target, tag: entry.tag },
      `${action} ${entry.name} (${entry.id})? ${action === 'remove' ? 'All VM files will be lost.' : 'Expiry remains unchanged. Running machines can incur charges.'}`
    )
    if (action === 'remove') return await removeVM(entry, confirmed)
    const before = await lookup(entry)
    const pause = action === 'pause'
    assert(
      pause ? before.state === 'running' : ['suspended', 'paused', 'stopped'].includes(before.state),
      'Machine state does not permit this operation.'
    )
    const verb = pause ? 'suspend' : before.state === 'stopped' ? 'start' : 'resume'
    const args = [verb, entry.id, '--json']
    await dispatch(verb, args, entry)
    await cli(args, { timeout: 180_000 })
    const after = await lookup(entry)
    assert(
      pause ? ['paused', 'suspended'].includes(after.state) : ready(after),
      'Requested transition unconfirmed. Check ' + entry.id
    )
    receipt(entry.id)
    return { machine: entry.id, state: after.state, deleteAt: after.deleteAt }
  }
  let result
  try {
    if (action === 'promote' || job) {
      const context = { db, home, target, scope, cli, signal, progress, checkScope, clean, ready, lookup,
        snapshots, sameSnapshot, allocation, create, removeVM, approve, dispatch, receipt, save: registry.save, finish }
      result = job ? await reserveWorker(context, job) : await promote(context)
    } else if (action === 'build') result = await build()
    else if (action === 'launch' || warm || action === 'delete') result = await manageSnapshot()
    else result = await manageMachine()
  } catch (err) {
    const pending = finish(false)
    if (pending) throw Error(`${err.message} Use /instabox reconcile ${pending}.`)
    throw err
  }
  const pending = finish(true)
  if (pending) result.warning = `${result.warning || ''} Use /instabox reconcile ${pending}.`
  return result
}
