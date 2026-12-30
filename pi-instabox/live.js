// Operator-only. Code and pickup alone can initiate connected model calls.
// Viewer reads, diagnostics, cancellation and file return carry no such authority.
import { codingCompletion, codingInput, codingNotice, discover, driveCoding } from './coding.js'
import { approvedWarmProject } from './coding-review.js'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { allocateWorker } from './manager.js'
import { autonomousDelivery } from './autonomous-access.js'
import { openRegistry, operation, scopeKey, unresolved } from './registry.js'
import { cleanDelivery, createProvider, waitForPause } from './provider.js'
import { loadProfile, previewProfile } from './profiles.js'
import { digest, publish } from './storage.js'
import { deadlines, idleSeconds } from './policy.js'
import { isTaskText, mayContinue } from './jobs.js'
import { transport } from './transport.js'
import { envelope, uuid, validArchive } from './protocol.js'
import { releaseDigest } from './release.js'
import { packInput } from './transfer.js'
import { retainInput } from './pilot.js'
import { check, control, fetchReview, observe, once, optional } from './client.js'

function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const st = lstatSync(path)
  check(st.isDirectory() && st.uid === process.geteuid() && !(st.mode & 0o077), 'Expected a private job directory.')
  return realpathSync(path)
}
function localJobs(root) {
  return readdirSync(root).filter(uuid).map(id => {
    const read = name => optional(join(root, id, name + '.json'))
    const worker = read('worker'), intent = read('intent'), kind = intent?.coding ? 'coding' : intent?.workspace ? 'workspace' : 'job'
    const phase = read('quiescent')?.guard || (read('accepted') ? 'accepted (last known)' :
      read('start') ? 'start uncertain' : read('failed') ? 'not launched' : 'preparing')
    return `${id} · ${kind} · ${intent?.name ?? 'unknown'} · ${worker?.entry.id ?? 'no worker receipt'} · ${phase}`
  })
}
const fixture = p => p.roles.main.model === 'fixture/mock' && p.roles.implementer.model === 'fixture/implementer-v1' &&
  p.roles.verifier.model === 'fixture/verifier-v1'
const identity = (a, b) => a && b && ['id', 'tag', 'name', 'source', 'deleteAt', 'workspace', 'codingKey', 'autonomous', 'accessPin'].every(k => a[k] === b[k])

// One provider scope, checkout identity, profile (including promotion) and
// protected release. A fresh job always snapshots the current working tree.
function projectKey(repo, profileDigest, release) {
  const path = realpathSync(repo), stat = lstatSync(path, { bigint: true })
  check(stat.isDirectory())
  return digest(JSON.stringify([path, `${stat.dev}:${stat.ino}`, profileDigest, release]))
}

// Read-only checkpoint readers share this same scoped ownership and access
// gate. No wake or provisioning is permitted without an explicit request.
export async function connect({ home, scope, run, signal, confirm }, jobId, entry, dir, { imageDigest, mayWake } = {}) {
  const idlePolicy = entry.workspace === true || !!entry.codingKey
  const checkScope = async () => {
    signal?.throwIfAborted()
    check(scopeKey(await run.scope({ signal })) === scopeKey(scope), 'Worker scope changed.')
  }
  const recheck = async ({ starting, allowSleep, waking, settlePause } = {}) => {
    await checkScope()
    const { db } = await openRegistry(home, scope)
    const owned = db.machines.filter(m => m.id === entry.id)
    const row = owned[0]
    const sealed = !starting && optional(join(dir, 'quiescent.json'))
    const archived = sealed && entry.codingKey && entry.activeJob === jobId &&
      Array.isArray(row?.codingHistory) && row.codingHistory.includes(jobId)
    check(owned.length === 1 && identity(row, entry) && row.role === 'worker' &&
      (row.activeJob === jobId || (sealed && !row.activeJob && row.lastJob === jobId) || archived),
      'Worker ownership changed. No request sent.')
    const pending = db.operations.find(op => unresolved(op) && op.intent.workspaceJob === jobId)
    if (idlePolicy && pending && !waking && (mayWake || !allowSleep))
      throw Error(`Unconfirmed workspace wake. Use /instabox reconcile ${pending.id}.`)
    if (starting) check(db.promoted?.id === entry.source && db.promoted.digest === imageDigest &&
      !db.operations.some(unresolved), 'Promotion or reservations changed.')
    const get = () => run(['get', entry.id, '--json'], { signal })
    const vm = settlePause ? await waitForPause(get, signal) : await get()
    check(!vm.error && vm.id === entry.id && vm.name === entry.name && vm.metadata?.piib === entry.tag &&
      vm.orgId === scope.workspace && vm.snapshot?.id === entry.source && vm.deleteAt === entry.deleteAt,
      'Worker identity or expiry changed. No request sent.')
    const paused = ['suspended', 'paused', 'suspending'].includes(vm.state)
    if (idlePolicy) check(vm.autoSuspendAfterSeconds === idleSeconds, 'Workspace idle policy changed.')
    check(((allowSleep && idlePolicy && paused) || (vm.state === 'running' && vm.runtime?.ready === true)) &&
      Date.parse(vm.deleteAt) > Date.now(),
      `Worker ${['paused', 'stopped', 'deleted'].includes(vm.state) ? vm.state : 'unavailable or expired'}. Do not resubmit.`)
    if (entry.autonomous) check(typeof entry.accessPin === 'string', 'Missing proxy identity.')
    const verifyDelivery = entry.autonomous === true ? autonomousDelivery : cleanDelivery
    check(await verifyDelivery(args => run(args, { signal }), scope, vm, entry.accessPin), 'Unverified worker access.')
    return paused && vm.state
  }
  const sleeping = await recheck({ allowSleep: !imageDigest, settlePause: mayWake })
  async function wake(reason, validate) {
    check(mayWake && sleeping && idlePolicy && typeof confirm === 'function', 'Interactive workspace confirmation required.')
    const registry = await openRegistry(home, scope)
    const current = registry.db.machines.find(row => row.id === entry.id)
    check(identity(current, entry) && (current.activeJob ?? current.lastJob) === jobId,
      'Only the current job can request a wake.')
    const op = operation(registry, { confirm, signal, checkScope })
    try {
      await op.approve({ action: 'resume', target: entry.id, workspaceJob: jobId, reasonDigest: digest(reason) },
        `Resume billable workspace ${jobId} on ${entry.id} without Vault? Expiry remains ${entry.deleteAt}.\n${reason}`)
      check(['suspended', 'paused'].includes(await recheck({ allowSleep: true, waking: true })), 'Workspace changed during confirmation.')
      validate()
      const args = ['resume', entry.id, '--no-vault', '--json']
      await op.dispatch('resume', args, current)
      await run(args, { signal, timeout: 180_000 })
      await recheck({ waking: true }) // re-read instead of trusting the resume response
      op.receipt(entry.id)
    } catch (error) {
      const pending = op.finish(false)
      if (pending) throw Error(`Resume unconfirmed. No prompt sent. Use /instabox reconcile ${pending}.`)
      throw error
    }
    op.finish(true)
  }
  return { wire: transport(run, entry.id, jobId, signal, entry.autonomous === true), recheck, sleeping, wake }
}

async function unpin(ctx, entry, jobId, snapshot) {
  const { db, save } = await openRegistry(ctx.home, ctx.scope)
  const row = db.machines.find(m => m.id === entry.id)
  check(identity(row, entry))
  // An older viewer may still be retrieving a sealed job. It must never
  // remove the pin belonging to the next attempt on the same machine.
  if (row.codingKey && row.codingHistory?.includes(jobId)) return
  check(!row.activeJob || row.activeJob === jobId)
  if (!row.activeJob || db.operations.some(unresolved)) return
  if (row.codingKey) {
    const { state, result, sealed, blocker } = snapshot ?? {}
    const settled = sealed && state.guard === 'exited' && state.execution === 'settled'
    if (settled && !result) return // packaging is still running
    row.codingReady = !!(settled && !blocker && validArchive(result) && result.partial === false &&
      result.envelopeDigest === state.envelopeDigest && result.inputDigest === state.inputDigest &&
      result.revision === state.revision && approvedWarmProject(ctx, state, result))
    if (sealed) row.codingHistory = [...(row.codingHistory ?? []), jobId]
  }
  delete row.activeJob
  row.lastJob = jobId
  save()
}

async function launch(options, root, name, task) {
  const { home, repo, run, signal, confirm, progress, scope, workspace } = options
  check(typeof confirm === 'function' && isTaskText(task), 'Expected interactive confirmation and plain task text.')
  const jobId = randomUUID(), dir = join(root, jobId)
  mkdirSync(dir, { mode: 0o700 })
  publish(join(dir, 'intent.json'), { jobId, name, taskDigest: digest(task), ...(workspace && { workspace }), ...(options.coding && { coding: true }) })
  let worker
  try {
    const preview = await retainInput({ home, name, repo, dest: join(dir, 'input') })
    const { profile: p, input } = preview
    check((options.coding || fixture(p)) && p.profileDigest === options.expectedProfile, 'Profile changed while preparing the job.')
    const coding = options.coding ? codingInput(preview, task, options.project) : undefined
    if (coding) {
      if (coding.contract === 'project') preview.projectV2 = true
      if (options.project?.focus) preview.focus = options.project.focus
      if (!coding.autonomous && coding.contract !== 'retry' && typeof options.clarify === 'function') preview.clarify = true
      check(options.operatorActive?.() !== false, 'No active coding operator.')
      if (!coding.autonomous) await discover(coding, options)
    }
    check(!input.files.some(file => file.path.toLowerCase() === 'instabox-diagnostic.txt'), 'Diagnostic output path occupied.')
    publish(join(dir, 'preview.json'), preview)
    const bin = join(dir, 'input.bin'), json = join(dir, 'input.json')
    const archive = await packInput(preview.retained, input, bin)
    const release = releaseDigest()
    const codingKey = coding?.warm ? projectKey(preview.repo, p.profileDigest, release) : undefined
    const review = [
      coding ? codingNotice(coding) : 'Controlled diagnostic only: actual Linux VM + Pi, fixture/mock on isolated loopback. No external model, children or verification.',
      workspace ? 'Persistent workspace: reuse this Pi session and files across tasks. Provider auto-suspends after 10 minutes idle. Continuing can resume this billable VM. Close before cutoff to package results.' : '',
      'Send the following task and retained tracked files (including working changes, excluding untracked files). Review for secrets.',
      `Profile ${name} r${p.revision} ${p.profileDigest} · release ${release}`,
      `Task: ${JSON.stringify(task)}`, `Input ${input.digest} at ${input.baseCommit}: ${JSON.stringify(input.files.map(f => f.path))}`,
      coding ? '' : 'An explicit allow-once writes instabox-diagnostic.txt in the sandbox. Idle pause may interrupt work; waits may cost money.',
      'Stop by 45 min before expiry. Final 30 min for retrieval only. No automatic early deletion or deadline extension.',
      options.autoReview && !coding ? 'Follow for up to 10 minutes per submission and collect completed changes in a private local review. No automatic merge. /instabox detach stops monitoring.' : '',
    ].filter(Boolean).join('\n')
    worker = await allocateWorker({ home, run, confirm, signal, progress, jobId, workspace, snapshotId: p.snapshotId,
      imageDigest: p.imageDigest, codingKey, autonomous: coding?.autonomous === true, preview: review, validate: actual => {
        if (codingKey) check(projectKey(repo, p.profileDigest, release) === codingKey, 'Project identity changed.')
        check((!coding || options.operatorActive?.() !== false) && scopeKey(actual) === scopeKey(scope) &&
          previewProfile(loadProfile(home, name)).profileDigest === p.profileDigest &&
          releaseDigest() === release && digest(readFileSync(bin)) === archive.digest, 'Scope, profile, input or release changed.')
      } })
    const { entry } = worker
    check(entry.autonomous === coding?.autonomous && entry.codingKey === codingKey && entry.activeJob === jobId, 'Unexpected coding reservation.')
    publish(join(dir, 'worker.json'), { entry })
    const { wire, recheck } = await connect(options, jobId, entry, dir, { imageDigest: p.imageDigest })
    const t0 = Date.now(), hello = await wire.request({ kind: 'hello' }), now = Date.now()
    check(hello.version === 1 && hello.releaseDigest === release && Number.isSafeInteger(hello.now) && now >= t0,
      'Unrecognized protected controller release or clock.')
    const skew = Math.max(Math.abs(hello.now - now), Math.abs(hello.now - t0)) + 1000
    const times = deadlines(Date.parse(entry.deleteAt), now, skew)
    const { input: data, binding } = envelope({ jobId, task, machineId: entry.id, tag: entry.tag, profileDigest: p.profileDigest,
      imageDigest: p.imageDigest, inputDigest: input.digest, archive, deadline: times.workUntil, releaseDigest: release, workspace, coding })
    publish(json, data)
    publish(join(dir, 'binding.json'), { binding, times })
    await recheck({ starting: true })
    if (coding) check(options.operatorActive?.() !== false, 'No active coding operator.')
    await wire.push(bin, 'input.bin')
    await wire.push(json, 'input.json')
    const staged = await wire.request({ kind: 'stage', binding })
    check(staged.staged === binding.envelopeDigest, 'Worker did not confirm the frozen input.')
    await recheck({ starting: true })
    check(Date.now() + skew + 60_000 < times.workUntil, 'Insufficient remaining work time.')
    publish(join(dir, 'start.json'), { at: Date.now(), envelopeDigest: binding.envelopeDigest })
    const provider = await wire.start()
    publish(join(dir, 'provider.json'), provider)
    return { follow: { target: jobId, after: 0, kind: 'launch' }, summary: `${jobId} · ${entry.id}${workspace ? ' · workspace · 10m idle pause' : codingKey ? ' · warm coding · 10m idle pause' : ''} · started, not yet Accepted. /instabox attach ${jobId}\nExpiry: ${entry.deleteAt}. No automatic early deletion.` }
  } catch (error) {
    if (optional(join(dir, 'start.json'))) throw Error(`Start uncertain for ${jobId}. Use /instabox reconcile ${jobId}; do not resubmit.`)
    publish(join(dir, 'failed.json'), { at: Date.now() })
    if (worker) await unpin(options, worker.entry, jobId)
    throw Error(`${error.message} Job ${jobId} not launched.${worker ? ` ${worker.entry.id} retained; charges may continue.` : ''}`)
  }
}

// Bind the operator's single confirmation to both the optional VM wake and
// this command. An idle snapshot is still required before any RPC write.
function workspaceRequest(client, { action, target, text }, { dir, input, preview }) {
  const next = action === 'continue', closing = action === 'close'
  const mayWake = next || closing || action === 'resume'
  if (mayWake) check(input.workspace === true || (action === 'resume' && input.coding?.warm === true), 'Not a persistent workspace.')
  const validate = () => {
    if (next || closing) check(!optional(join(dir, 'quiescent.json')) && Date.now() + (next ? 60_000 : 0) < input.deadline,
      'Workspace already closed or too close to its work cutoff. No task sent.')
    if (next) check(typeof client.repo === 'string' && realpathSync(client.repo) === preview.repo &&
      previewProfile(loadProfile(client.home, preview.profile.name)).profileDigest === input.profileDigest &&
      releaseDigest() === input.releaseDigest, 'Workspace checkout, profile or release changed. No task sent.')
  }
  const reason = next ? `Continue ${target} in the same Pi session and remote files, without uploading local changes?\nTask: ${JSON.stringify(text)}` :
    closing ? `Close workspace ${target} and package its files? The VM is not deleted.` : 'Restore processes only. No new task.'
  async function send(ctx, snapshot) {
    check(snapshot.active && snapshot.idle, 'Workspace not idle. Attach to inspect the current task.')
    if (next) check(mayContinue(snapshot.state), 'Workspace too late or at its command limit.')
    if (!ctx.sleeping) check(await client.confirm?.(reason) === true, 'No workspace command sent.')
    validate()
    if (next) {
      // Also check a previously resumed machine: a failed clock probe must
      // not become permission to send on the next (now warm) invocation.
      const before = Date.now(), hello = await ctx.wire.request({ kind: 'hello' })
      check(hello.version === 1 && hello.releaseDigest === input.releaseDigest && Number.isSafeInteger(hello.now) &&
        Math.max(Math.abs(hello.now - before), Math.abs(hello.now - Date.now())) < 30_000,
        'Workspace clock or release unconfirmed. No task sent.')
    }
    return control(ctx, next ? { kind: 'continue', text } : { kind: 'close' }, snapshot)
  }
  return { mayWake, validate, reason, send: next || closing ? send : undefined }
}

export async function live({ action, target, text, test = false, warm = false, focus, autonomous = false }, options = {}) {
  check(typeof test === 'boolean' && typeof warm === 'boolean' && typeof autonomous === 'boolean' &&
    (focus === undefined || (Array.isArray(focus) && focus.length > 0)) && !(autonomous && warm) &&
    (action === 'code' || (!test && !warm && !autonomous && !focus)),
    'Project flags are only valid with code.')
  const home = resolve(options.home || process.env.PI_INSTABOX_HOME ||
    join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'instabox'))
  const { run = createProvider(), signal, confirm, decide } = options
  let expectedProfile
  const coding = action === 'code'
  const starting = coding || action === 'run' || action === 'workspace'
  check(starting || ['jobs', 'pickup', 'attach', 'status', 'continue', 'close', 'resume', 'steer', 'decisions', 'cancel', 'fetch', 'reconcile'].includes(action))
  if (action === 'continue') check(isTaskText(text), 'Expected plain follow-up text.')
  if (starting) {
    const profile = loadProfile(home, target)
    if (coding) {
      check(typeof confirm === 'function' && options.operatorActive?.() !== false, 'Coding requires an interactive approval.')
    } else check(fixture(profile), 'Only the exact fixture/mock diagnostic profile is enabled. No live inference.')
    expectedProfile = previewProfile(profile).profileDigest
    check(isTaskText(text), 'Expected plain task text.')
    const checkout = realpathSync(options.repo), stateHome = realpathSync(home)
    check(checkout !== stateHome && !stateHome.startsWith(checkout + '/'), 'Keep InstaBox state outside the checkout.')
  } else if (action !== 'jobs') check(uuid(target), 'Expected a stable job UUID.')
  const scope = await run.scope({ signal })
  const root = privateDir(join(privateDir(join(home, 'jobs')), scopeKey(scope)))
  const client = { ...options, home, scope, run, expectedProfile, coding, project: { test, warm, focus, autonomous }, workspace: action === 'workspace' }
  if (action === 'jobs') return { summary: localJobs(root).join('\n') || 'No recorded jobs in this scope.' }
  if (starting) {
    const started = await launch(client, root, target, text)
    if (!coding || autonomous) return started
    target = started.follow.target
    options.progress?.(started.summary)
  }
  const dir = join(root, target), read = name => optional(join(dir, name + '.json'))
  const worker = read('worker'), staged = read('binding'), launchIntent = read('start')
  if (!worker || !staged || !launchIntent) {
    check(action === 'reconcile' && read('intent'), 'No matching dispatched job in this scope.')
    const { db } = await openRegistry(home, scope)
    const op = db.operations.find(op => op.intent.jobId === target)
    const entry = db.machines.find(m => m.activeJob === target)
    if (entry && read('failed') && op && !unresolved(op)) await unpin(client, entry, target)
    return { summary: `${target}: no background launch recorded. ${entry?.id ?? ''} ${op ? `Inspect /instabox reconcile ${op.id}` : ''} No retry.` }
  }
  const { entry } = worker, { binding } = staged, input = read('input'), preview = read('preview')
  check(target === binding.jobId && binding.envelopeDigest === launchIntent.envelopeDigest &&
    binding.envelopeDigest === digest(JSON.stringify(input)) && input.machineId === entry.id && input.tag === entry.tag &&
    input.profileDigest === preview.profile.profileDigest && input.imageDigest === preview.profile.imageDigest &&
    input.inputDigest === preview.input.digest && entry.source === preview.profile.snapshotId &&
    input.workspace === entry.workspace && entry.autonomous === input.coding?.autonomous && !!entry.codingKey === (input.coding?.warm === true) && input.deadline === staged.times.workUntil &&
    staged.times.deleteAt === Date.parse(entry.deleteAt))
  // A diagnostic steer would consume the current revision's one-shot
  // command slot even though the coding worker will refuse to run it.
  if (input.coding) check(!['steer', 'decisions'].includes(action),
    'Connected coding tasks are fixed at approval. Use status, pickup or cancel.')
  const request = workspaceRequest(client, { action, target, text }, { dir, input, preview })
  request.validate()
  const ctx = { dir, binding, input, preview, home, scope, ...await connect(client, target, entry, dir, request) }
  if (ctx.sleeping && !request.mayWake) {
    const notice = `${target} · ${entry.id} · workspace ${ctx.sleeping} · expiry ${entry.deleteAt}. ` +
      `No wake requested. /instabox resume ${target}` + (input.workspace && Date.now() + 60_000 < input.deadline ? ` or /instabox continue ${target} <task>` : '')
    check(['status', 'attach', 'reconcile'].includes(action), notice)
    return { summary: notice, stopFollowing: true }
  }
  if (ctx.sleeping) {
    await ctx.wake(request.reason, request.validate)
    request.validate()
  }
  if (action === 'resume') return { summary: `${target} · ${entry.id} · workspace running. No prompt sent. /instabox attach ${target}` }
  if (action === 'pickup' && input.coding?.autonomous)
    throw Error(`Autonomous jobs need no host inference. Use /instabox attach ${target} or /instabox diff ${target}.`)
  if (coding || action === 'pickup') {
    try {
      const snapshot = await driveCoding(ctx, client, action === 'pickup')
      if (snapshot.sealed) await unpin(ctx, entry, target, snapshot)
      return codingCompletion(snapshot, target)
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted()
      throw Error(`${target}: connected pilot stopped. ${error.message} Inspect /instabox status ${target} or cancel. Do not resubmit.`)
    }
  }
  const cursor = join(dir, 'cursor.json')
  const after = action === 'attach' ? optional(cursor)?.after ?? 0 : 0
  const provider = action === 'reconcile' && read('provider')
  const wait = provider && await ctx.wire.wait(provider.jobId)
  const status = wait?.status === 'exited' ? `exited/${wait.exitCode}` : 'unknown'
  let snapshot
  try { snapshot = await observe(ctx, after) } catch (error) {
    if (action !== 'reconcile' || signal?.aborted) throw error
    return { summary: `${target} · provider: ${status}. Journal unavailable or inconsistent. Stop unconfirmed. No retry.` }
  }
  const { state, summary, terminal } = snapshot
  if (snapshot.sealed) await unpin(ctx, entry, target, snapshot)
  // Polling a settled workspace with exec would itself count as activity.
  // Never parse display text to infer completion. An exited guard may be
  // visible before the package process has published its final archive.
  const complete = !snapshot.blocker && snapshot.sealed && state?.guard === 'exited' && state.execution === 'settled'
  const idle = !!(snapshot.idle && snapshot.active)
  const ready = idle || (complete && validArchive(snapshot.result) && snapshot.result.partial === false)
  const observation = {
    revision: state?.revision ?? 0, decision: !!(snapshot.active && state?.decision),
    commands: state?.commands.filter(c => uuid(c?.id) && ['continue', 'answer', 'close'].includes(c.kind))
      .map(({ id, kind, status }) => ({ id, kind, status })) ?? [], packaging: !!(complete && !snapshot.result),
    ...(ready && { checkpoint: { revision: state.revision, kind: idle ? 'idle' : 'sealed' } }),
  }
  if (action === 'status') return { summary: `${summary}\nExpiry ${entry.deleteAt}`, terminal, observation }
  if (action === 'attach') return {
    observation, stopFollowing: !!snapshot.idle,
    summary: `${summary}\n${preview.profile.name} r${preview.profile.revision} · expiry ${entry.deleteAt}`, terminal,
    // The next read omits the events just acknowledged. That alone must not
    // repeat the same notice. Guard and deadline changes can occur without a new event.
    followKey: state && JSON.stringify([state.revision, state.execution, state.guard, !!snapshot.active, !!state.decision]),
    displayed() {
      if (state && state.revision > (optional(cursor)?.after ?? 0)) publish(cursor, { after: state.revision }, true)
    },
  }
  if (action === 'reconcile') {
    if (!state?.guard && wait?.status === 'exited') return {
      summary: `${target} · provider: ${status}. Controller exited without a guard receipt. Stop unconfirmed. No retry.`,
    }
    return { summary: `${summary}\nProvider: ${status}. No retry.` }
  }
  if (action === 'fetch') return fetchReview(ctx, snapshot)
  if (request.send) return request.send(ctx, snapshot)
  if (action === 'decisions') {
    const d = state?.decision
    if (!d || !snapshot.active) return { summary: 'No live diagnostic decision.' }
    check(typeof decide === 'function' && d.expires === input.deadline && typeof d.id === 'string' && d.id.length <= 128)
    const approved = await decide(`Job ${target} · attempt ${binding.attempt} · ${entry.id}\nAllow writing instabox-diagnostic.txt once in the isolated candidate? Deny leaves it unchanged. Expires ${new Date(d.expires).toISOString()}.`)
    if (typeof approved !== 'boolean') return { summary: 'No answer sent.' }
    return control(ctx, { kind: 'answer', confirmed: approved, decisionId: d.id }, snapshot)
  }
  if (action === 'steer') check(isTaskText(text), 'Expected plain steering text.')
  else check(await confirm?.(`Cancel job ${target} on ${entry.id}? Stop the isolated processes, retain partial evidence and keep the billable VM.`) === true, 'No cancellation sent.')
  return control(ctx, action === 'steer' ? { kind: 'steer', text } : { kind: 'cancel' }, snapshot)
}
