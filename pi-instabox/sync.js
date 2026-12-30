// Operator-only. A fetch can stage a merge; only an explicit merge or undo
// can touch the project. Neither operation needs a network connection.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { check } from './client.js'
import { occupied } from './pilot.js'
import { uuid } from './protocol.js'
import { createProvider } from './provider.js'
import { scopeKey } from './registry.js'
import { makePatch } from './review.js'
import { captureLocal, applyLocal, undoLocal } from './sync-apply.js'
import { managedSource } from './sync-managed.js'
import { canAdoptReview } from './sync-policy.js'
import { changes, warmSource } from './sync-remote.js'
import { prepareReview, resolveReview, reviewInfo, exportReview, verifyReview } from './sync-review.js'
import { withSyncState } from './sync-state.js'
import { remoteDir } from './sync-wire.js'
import { manifestTree } from './workspace.js'

const fresh = async parent => {
  const path = join(parent, randomUUID())
  await mkdir(path, { mode: 0o700 })
  return path
}
const identical = (a, b) => a.digest === b.digest && a.indexDigest === b.indexDigest && a.headDigest === b.headDigest && a.baseCommit === b.baseCommit
const list = files => JSON.stringify(files)

async function patchFile(before, after, path, from, to) {
  const artifact = await makePatch(before, after)
  check(artifact.inputDigest === from && artifact.candidateDigest === to, 'Review inputs changed.')
  await writeFile(path, artifact.patch, { flag: 'wx', mode: 0o600, flush: true })
  return { path, digest: artifact.patchDigest }
}

async function show(target, review, info, transferredBytes) {
  const { worktree, changed, conflicts } = info ?? await reviewInfo(review.dir)
  const summary = [
    `${target} · review ready · local merge not verified. Local checkout and Git index untouched.`,
    review.coding && (review.coding.projectTests ?
      `Remote candidate: independent approval and isolated ${review.coding.projectTests.runner === 'node-test' ? 'Node' : review.coding.projectTests.runner === 'python-unittest' ? 'Python' : 'Node and Python'} tests passed (${review.coding.projectTests.files.length} test files).` : review.coding.tests ?
      `Remote retry candidate: independent approval and ${review.coding.tests.cases} protected cases passed on VM and host.` :
      'Remote candidate: independent model approval only. No project tests run.'),
    review.coding && `Implementer ${review.coding.implementation} · verifier ${review.coding.verifier} · ${review.coding.usage.length} model calls`,
    transferredBytes !== undefined && `Downloaded ${transferredBytes} content bytes.`,
    `Remote patch: ${review.patch.path}`, `Local merge worktree: ${worktree}`,
    `Changed upstream: ${list(changed)}`,
    ...conflicts.map(c => `#${c.number} ${c.reason}: ${JSON.stringify(c.path)}`),
    conflicts.length ? `/instabox resolve ${target} N local|remote|edited` : `No unresolved conflicts. /instabox merge ${target}`,
  ].filter(Boolean).join('\n')
  return { summary, worktree, changed, conflicts, patch: review.patch.path, transferredBytes, ...(review.coding && { coding: review.coding }) }
}

async function stageChanges(ctx, session) {
  const { target, signal, run, action } = ctx
  const { state, root } = session
  const scope = await run.scope({ signal }), key = scopeKey(scope)
  check(!state.scope || state.scope === key, 'This sync belongs to another InstaBox scope.')
  const previous = state.head ?? null
  const manual = target.startsWith('m_')
  const note = ctx.observation
  if (note) {
    if (manual) {
      check(note.kind === 'manual' && previous && note.generation === previous.id && note.digest === previous.digest,
        'The watched directory is no longer current.')
    } else {
      check(['idle', 'sealed'].includes(note.kind) && Number.isSafeInteger(note.revision) && note.revision > 0,
        'Invalid automatic checkpoint.')
      if (state.collected?.revision === note.revision && state.collected.kind === note.kind)
        return { skipped: true, summary: `${target} · checkpoint already collected.` }
    }
  }
  // In particular, never replace a worktree which someone might be editing.
  if ((note || ctx.prepareWarm) && state.review) return {
    held: true, warning: true,
    summary: `${target} · pending review kept. /instabox conflicts ${target} to inspect; /instabox diff ${target} to refresh explicitly.`,
  }
  if (manual && !previous) check(action === 'sync', `Use /instabox sync ${target} to approve the initial upload.`)
  const source = manual && await warmSource({ ...ctx, scope }, state)
  const stage = await fresh(root)
  let retained = false
  function save(changes) {
    // Do not discard a tree if publication reached rename but fsync failed.
    if (changes.head || changes.review) retained = true
    session.save(changes)
  }
  try {
    const result = await compare(ctx, { state, scope, key, source, previous, stage, save })
    if (note && !manual) session.save({ scope: key, collected: { kind: note.kind, revision: note.revision } })
    if (manual && ctx.prepareWarm && result.remote && !result.local?.length) {
      const { id: generation, digest } = state.head
      // Runs after the checkout lock has been released, with a fresh lifetime.
      result.watch = async signal => {
        const reader = await warmSource({ ...ctx, scope, signal }, state)
        return await reader.changed() ? { kind: 'manual', generation, digest } : null
      }
    }
    return result
  } finally {
    // A declined preview or unchanged comparison need not leave a complete
    // checkout behind. Keep unconfirmed upload evidence for inspection.
    if (!retained && !existsSync(join(stage, 'upload.json'))) await rm(stage, { recursive: true, force: true })
  }
}

async function compare(ctx, { state, scope, key, source, previous, stage, save }) {
  const { target, home, repo, signal, run, action, confirm } = ctx
  const manual = !!source, local = join(stage, 'local')
  const expected = await captureLocal(repo, local, state.owned)
  if (manual && !previous) return source.push({ local, expected, stage, save })

  const snapshot = manual ? await source.read(join(stage, 'remote')) :
    await managedSource({ home, repo, scope, run, signal, target, dir: await fresh(stage), previous, observation: ctx.observation })
  const { remote, base, inputDigest, transferredBytes, revision } = snapshot
  check(!previous || (base === previous.base && previous.digest === inputDigest &&
    (manual || revision >= previous.revision)), 'Stale sync baseline or checkpoint revision.')
  const [before, current] = await Promise.all([manifestTree(base), manifestTree(remote)])
  check(before.digest === inputDigest && current.digest === snapshot.digest, 'Transferred tree changed.')
  signal?.throwIfAborted()
  const pending = state.review
  if (pending && identical(expected, pending.expected) && pending.head.digest === current.digest && action === 'sync') {
    return show(target, pending, undefined, transferredBytes)
  }
  if (pending) {
    check(await confirm?.(`Replace the pending review for ${target}? Resolutions are not carried forward. ` +
      `Prior review directory: ${pending.dir}. The checkout will not change.`) === true,
      'Kept previous review.')
    signal?.throwIfAborted()
  }
  if (current.digest === inputDigest) {
    if (pending) save({ review: null })
    const modified = changes(before.files, expected.files)
    if (manual && modified.length && action === 'sync') {
      await rm(remote, { recursive: true }) // duplicate of the verified retained base
      return source.push({ local, expected, remoteDigest: current.digest, stage, save })
    }
    const path = manual ? remoteDir(previous.id) : undefined
    return { transferredBytes, remote: path, changed: [], local: modified, summary: [
      `${target} · no new remote changes.`, path && `Work in ${path}`,
      modified.length && `Local differences: ${list(modified)}`,
      manual && modified.length && `/instabox sync ${target} to preview upload.`,
      !manual && 'Managed checkpoints are read-only.',
    ].filter(Boolean).join('\n') }
  }

  // A returned addition must not hide an ignored/unapproved local file.
  // Do not read that file into a worktree or send it to the VM.
  const localPaths = new Set(expected.files.map(f => f.path)), known = new Set(before.files.map(f => f.path))
  for (const { path } of current.files) {
    if (!known.has(path) && !localPaths.has(path) && await occupied(repo, path))
      throw Error(`New remote path collides with an unselected local path: ${JSON.stringify(path)}. Move it aside and refresh.`)
  }
  const patch = await patchFile(base, remote, join(stage, 'remote.patch'), inputDigest, current.digest)
  const dir = await fresh(stage)
  const info = await prepareReview({ dir, base, local, remote })
  const head = { base: remote, digest: current.digest, ...(manual ? { id: previous.id } : { revision }) }
  const review = { dir, base, inputDigest, local, expected, patch, head, ...(snapshot.coding && { coding: snapshot.coding }) }
  signal?.throwIfAborted()
  save({ scope: key, review })
  return show(target, review, info, transferredBytes)
}

async function integrate({ repo, target, signal, confirm }, { state, root, transact }) {
  const { dir, local, base, expected, head, inputDigest, patch } = state.review
  const info = await reviewInfo(dir)
  check(!info.conflicts.length, `Unresolved conflicts. /instabox conflicts ${target}`)
  const stage = await fresh(root), after = join(stage, 'merged')
  const merged = await exportReview(dir, after)
  const proposed = await patchFile(local, after, join(stage, 'local.patch'), expected.digest, merged.digest)
  const context = `${target} · unverified local integration only. No commit or remote write.\n` +
    `Review: ${info.worktree}\nExact local patch: ${proposed.path} (${proposed.digest})`
  const existing = new Set(expected.files.map(f => f.path)), prior = new Set(state.owned)
  const owned = merged.files.map(f => f.path).filter(p => prior.has(p) || !existing.has(p))
  const tx = { dir: join(stage, 'transaction'), kind: 'merge', owned, head }
  // Persist intent before the first possible mutation. applyLocal checks the
  // real index, HEAD, files, modes and collisions again AFTER the dialog.
  await transact(tx, async () => {
    await applyLocal({ repo, dir: tx.dir, before: local, after, expected, desired: merged.digest, owned: state.owned,
      signal, context, confirm: async message => {
        const approved = await confirm?.(message)
        if (approved !== true) return false
        const [original, remote, before, intactWorktree] = await Promise.all([
          manifestTree(base), manifestTree(head.base), manifestTree(local), verifyReview(dir, merged.digest, [patch, proposed]),
        ])
        check(canAdoptReview({ approved, active: !signal?.aborted, resolved: !info.conflicts.length,
          intactBase: original.digest === inputDigest, intactRemote: remote.digest === head.digest,
          intactLocal: before.digest === expected.digest, intactWorktree,
        }),
        'Review or patch changed during approval. No files applied.')
        return true
      } })
  })
  check(state.undo?.dir === tx.dir, `Merge incomplete. Inspect local state and /instabox undo ${target}.`)
  const changed = changes(expected.files, merged.files)
  return { changed, patch: proposed.path, summary: [
    `${target} · integrated locally: ${list(changed)}. No staging or commit.`,
    head.id && merged.digest !== head.digest && `Run /instabox sync ${target} to send the merged differences before the next task.`,
    `/instabox undo ${target} to restore the last integration.`,
  ].filter(Boolean).join('\n') }
}

async function undo({ target, repo, confirm, signal }, { state, transact }) {
  const recovery = !!state.pending
  const tx = state.pending ?? (state.undo && { dir: state.undo.dir, kind: 'undo' })
  check(tx, 'No local integration to undo.')
  await transact(tx, async () => {
    await undoLocal({ dir: tx.dir, repo, confirm, signal, context: [
      `${target} · ${recovery ? 'Recover interrupted local sync' : 'Restore the last local integration'}. No remote changes.`,
      state.review && 'A newer review may need to be refreshed.',
    ].filter(Boolean).join('\n') })
  })
  return { summary: `${target} · local changes rolled back. Remote files untouched. Refresh before the next task.` }
}

export async function sync(request, options = {}) {
  const { action, target, number, choice } = request
  check(['sync', 'diff', 'conflicts', 'resolve', 'merge', 'undo'].includes(action) && typeof target === 'string' &&
    (/^m_[\w-]{1,120}$/.test(target) || uuid(target)), 'Expected a warm m_ID or a job UUID.')
  const { signal, run = createProvider() } = options
  signal?.throwIfAborted()
  const repo = await realpath(options.repo)
  const home = await realpath(options.home || process.env.PI_INSTABOX_HOME ||
    join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'instabox'))
  const observation = options.observation
  const prepareWarm = options.prepareWarm === true
  check(!observation || (action === 'diff' && !prepareWarm), 'Automatic readback can only stage a diff.')
  check(!prepareWarm || (action === 'sync' && target.startsWith('m_')), 'Expected a manual warm worker.')
  const ctx = { action, target, repo, home, signal, run, observation, prepareWarm,
    confirm: observation ? undefined : options.confirm }
  return withSyncState(ctx, async session => {
    const { state } = session
    if (action === 'undo') return undo(ctx, session)
    check(!state.pending, `Interrupted local integration. Use /instabox undo ${target} before continuing.`)
    if (action === 'sync' || action === 'diff') return stageChanges(ctx, session)
    const review = state.review
    check(review, `No pending review. Use /instabox diff ${target}.`)
    if (action === 'merge') return integrate(ctx, session)
    const info = action === 'resolve' ? await resolveReview({ dir: review.dir, number, choice }) : undefined
    return show(target, review, info)
  })
}
