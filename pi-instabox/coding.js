// Explicit connected pilot only. Viewing a journal must never exercise this
// authority. The VM cannot choose prompts, credentials, model IDs or tools.
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { check, observe } from './client.js'
import { answerRole } from './coding-exchange.js'
import { checkModels } from './coding-provider.js'
import { projectInput, projectNotice } from './coding-project.js'
import { loadProfile, previewProfile } from './profiles.js'
import { validArchive } from './protocol.js'
import { releaseDigest } from './release.js'
import { roles, validCoding } from './remote/coding-contract.mjs'
import { original, specification } from './remote/retry.mjs'
import { digest } from './storage.js'

export function codingInput(preview, task, { test = false, warm = false, focus, autonomous = false } = {}) {
  const { input, retained, profile } = preview
  const [file] = input.files
  const models = Object.fromEntries(roles.map(role => [role, profile.roles[role].model]))
  check(typeof autonomous === 'boolean' && !(autonomous && warm), 'Autonomous jobs require a dedicated one-shot VM.')
  if (task === specification) check(!test && !warm && !focus && !autonomous && input.files.length === 1, 'Use --retry-pilot alone in its one-file checkout.')
  else if (test || warm || focus || autonomous || input.files.length !== 1 || file.size > 12 * 1024 || !validCoding({ file: file.path, source: file.sha256, models, contract: 'text' })) {
    const project = projectInput(preview, models, { test, warm, focus, autonomous })
    check(validCoding(project), 'Invalid project or model assignment. Use a dedicated DeepSeek profile for --autonomous.')
    return project
  }
  check(file.size > 0 && file.size <= 12 * 1024 && file.mode === 0o100644,
    'Expected a non-executable tracked source file (up to 12 KiB).')
  const coding = { file: file.path, source: file.sha256, models, contract: task === specification ? 'retry' : 'text' }
  check(validCoding(coding), 'Unsupported pilot file or model assignment. Use an exact connected coding profile and a root-level source file.')
  const bytes = readFileSync(join(retained, file.path))
  const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
  check(digest(bytes) === coding.source && text.trim() && !text.includes('\0') && (coding.contract !== 'retry' || text === original),
    'Invalid text or wrong retry fixture. No files sent.')
  return coding
}

export const discover = async (coding, { signal, discoverModels = checkModels }) =>
  discoverModels([...new Set(Object.values(coding.models))], { signal })

export function codingNotice(coding) {
  if (coding.contract === 'project') return projectNotice(coding)
  return [
    'Connected coding pilot. Up to 3 billable model calls via this Mac’s Pi login; keep Pi connected. No credentials on VM.',
    `Main: ${coding.models.main} · implementer: ${coding.models.implementer} · independent read-only verifier: ${coding.models.verifier}`,
    `Send task and ${coding.file} (${coding.source}) to InstaBox and these models. The verifier also sees the proposed file.`,
    coding.contract === 'retry' ? 'Retry fixture: deterministic checks on the returned file.' :
      'Review only: no project code or tests will run. Main may ask one question; sending an answer requires separate approval.',
    'No automatic merge, retry, model fallback, wake or VM deletion. Use cancel for a running job.',
  ].join('\n')
}

// An exclusive intent in answerRole binds every provider call across processes.
// Disconnection between intent and receipt is deliberately not auto-recoverable.
export async function driveCoding(ctx, client, reconnect) {
  const { input, binding, preview } = ctx, { progress, confirm, signal, repo, home } = client
  const id = binding.jobId, { coding } = input
  function active() {
    signal?.throwIfAborted()
    check(client.operatorActive?.() !== false && typeof confirm === 'function' && realpathSync(repo) === preview.repo &&
      releaseDigest() === input.releaseDigest && previewProfile(loadProfile(home, preview.profile.name)).profileDigest === input.profileDigest,
    'Connected coding profile, operator or checkout changed.')
  }
  active()
  check(coding && !coding.autonomous && !input.workspace && JSON.stringify(codingInput(preview, input.task, {
    test: !!coding.tests?.length, warm: coding.warm === true, focus: preview.focus,
  })) === JSON.stringify(coding), 'No matching coding job.')
  if (reconnect) {
    check(await confirm(`Reconnect to ${id} and authorize remaining calls? No previous invocation will be retried.\n${codingNotice(coding)}\nTask: ${JSON.stringify(input.task)}`) === true,
      'No further model calls approved.')
    active()
    await discover(coding, client)
  }
  const priorCheck = ctx.recheck
  const bound = { ...ctx, recheck: async () => { active(); await priorCheck(); active() } }
  let last, packaging = 0, revision, lastChange = Date.now()
  for (;;) {
    await bound.recheck()
    const snapshot = await observe(ctx)
    const { state, active: accepted, terminal, sealed, result } = snapshot
    if (terminal) {
      if (!sealed || state.guard !== 'exited' || state.execution !== 'settled' || result || ++packaging > 8) return snapshot
    } else {
      const now = Date.now()
      check(now < input.deadline, 'Coding cutoff reached. No model call sent.')
      if (state?.revision !== revision) { lastChange = now; revision = state?.revision }
      // Do not keep issuing provider calls until VM expiry if a controller
      // stalls. A fresh pickup rechecks the current role and all prior claims.
      check(now - lastChange < 300_000, 'No worker progress for five minutes. Check status before pickup.')
      if (coding.tests?.length && state?.execution === 'settled' && last !== 'testing') {
        last = 'testing'
        progress?.(`${id} · waiting for the isolated project test service and final shutdown receipt`)
      }
      if (accepted && state.inference) {
        active()
        const { role } = state.inference
        check(roles.includes(role), 'Unrecognized role.')
        if (last !== role) progress?.(`${id} · ${role} · ${coding.models[role]}`)
        last = role
        await answerRole(bound, snapshot, { signal, infer: client.infer, clarify: client.clarify })
      }
    }
    await pause(1500, undefined, { signal })
  }
}

export function codingCompletion(snapshot, target) {
  const { state, sealed, result } = snapshot
  if (snapshot.blocker) return { target, terminal: true, warning: true, summary: snapshot.summary }
  const complete = sealed && state.guard === 'exited' && state.execution === 'settled' && validArchive(result) && result.partial === false
  return { target, terminal: true, warning: !complete,
    summary: snapshot.summary + (complete ? `\nSealed coding candidate. Inspect the private review, or use /instabox diff ${target} if it was not collected.` :
      `\nCoding did not produce a complete result. /instabox reconcile ${target}; do not resubmit.`),
    ...(complete && { observation: { checkpoint: { kind: 'sealed', revision: state.revision } } }) }
}
