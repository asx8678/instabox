// Package-side dry run only. Inputs and reviews are new sibling directories in
// a trusted private staging area, never Git worktrees in the user's checkout.
import { randomUUID } from 'node:crypto'
import { lstat, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { loadProfile, previewProfile } from './profiles.js'
import { captureInput } from './workspace.js'
import { reconstruct } from './review.js'

export async function retainInput({ home, name, repo, dest, untracked = [] }) {
  const profile = previewProfile(loadProfile(home, name))
  if (!Array.isArray(untracked)) throw Error('Expected a list of approved paths.')
  const approved = [...untracked]
  const input = await captureInput(repo, dest, { untracked: approved })
  return { profile, input, retained: await realpath(dest), repo: await realpath(repo), untracked: approved }
}

function changes(before, after) {
  const entries = (tree) => new Map(tree.files.map((f) => [f.path, `${f.mode}:${f.sha256}`]))
  const a = entries(before), b = entries(after)
  return [...new Set([...a.keys(), ...b.keys()])].filter((path) => a.get(path) !== b.get(path)).sort()
}

// A candidate addition can collide with a local ignored or unapproved file.
// Check only existence, never contents, and don't descend through a symlink.
export async function occupied(repo, path) {
  const parts = path.split('/')
  let file = repo
  for (const [i, part] of parts.entries()) {
    file = join(file, part)
    let info
    try { info = await lstat(file) } catch (e) { return e.code !== 'ENOENT' }
    if (!info.isDirectory() || i === parts.length - 1) return true
  }
  return false
}

// The preview is local trusted state, not supplied by the patch producer.
// Reconstruct from the retained bytes even if the local checkout has moved on.
export async function localReview(preview, artifact) {
  const { retained, input, repo, untracked } = preview
  if (artifact.inputDigest !== input.digest) throw Error('Patch is for a different input.')
  const parent = dirname(retained)
  const path = join(parent, 'review-' + randomUUID())
  const candidate = await reconstruct(retained, artifact, path)
  const changed = changes(input, candidate)
  const scratch = join(parent, 'compare-' + randomUUID())
  let current
  try {
    current = await captureInput(repo, scratch, { untracked })
  } catch {
    // Never treat a failed rescan (e.g. an approved untracked file was moved)
    // as agreement, and never delete a path we did not successfully create.
    return { path, candidate, changed, divergence: 'unknown', conflicts: null }
  }
  await rm(scratch, { recursive: true })
  const local = changes(input, current)
  const both = new Set(changes(current, candidate))
  const affected = new Set(changed)
  const conflicts = local.filter((file) => affected.has(file) && both.has(file))
  const known = new Set([...input.files, ...current.files].map((file) => file.path))
  for (const file of changed) {
    if (!known.has(file) && await occupied(repo, file)) conflicts.push(file)
  }
  conflicts.sort()
  const divergence = conflicts.length || local.length || current.baseCommit !== input.baseCommit ? 'changed' : 'unchanged'
  return { path, candidate, changed, divergence, local, conflicts }
}
