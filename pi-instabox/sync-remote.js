import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { check } from './client.js'
import { cleanDelivery } from './provider.js'
import { openRegistry, scopeKey, unresolved } from './registry.js'
import { digest, publish } from './storage.js'
import { captureLocal } from './sync-apply.js'
import { canSendDelta } from './sync-policy.js'
import { remoteDir, syncWire } from './sync-wire.js'
import { assertWarmOwner, matchesWarm } from './warm.js'
import { manifestTree } from './workspace.js'

// Scope and identity are checked before the operator is asked, and again at
// the point of transfer. Never provision, resume, or adopt an arbitrary m_ID.
export async function warmSource(ctx, state) {
  const { run, home, repo, signal, scope, target } = ctx
  const key = scopeKey(scope), project = digest(repo)
  let binding = state.binding, expiry
  async function recheck() {
    signal?.throwIfAborted()
    check(scopeKey(await run.scope({ signal })) === key, 'Sync provider scope changed.')
    const { db } = await openRegistry(home, scope)
    check(!db.operations.some(unresolved), 'Resolve pending InstaBox operations before sync.')
    const entry = db.machines.find(m => m.id === target)
    assertWarmOwner(db, entry, project)
    const image = db.snapshots.find(s => s.id === entry.source)
    expiry = Date.parse(entry.deleteAt)
    const observed = digest(JSON.stringify([key, target, entry.name, entry.tag, entry.source, entry.deleteAt, project]))
    binding ??= observed
    check(binding === observed && image?.restoreSize, 'The warm worker or snapshot changed.')
    const cli = args => run(args, { signal })
    const vm = await cli(['get', target, '--json'])
    check(matchesWarm(vm, entry, scope, image.restoreSize) && await cleanDelivery(cli, scope, vm),
      'Warm workspace identity, expiry or access changed.')
    check(vm.state === 'running' && vm.runtime?.ready === true,
      `Workspace is not running. Use /instabox warm ${entry.source} first.`)
  }
  await recheck()
  const wire = syncWire({ run, id: target, signal, check: recheck })
  const previous = state.head ? { id: state.head.id, digest: state.head.digest } : null
  return {
    binding,
    changed: () => {
      check(previous, 'No active generation to watch.')
      check(expiry > Date.now() + 330_000, 'Too close to VM expiry for a five-minute watch.')
      return wire.changed(previous)
    },
    async read(dest) {
      const base = state.head.base
      check((await manifestTree(base)).digest === previous.digest, 'Retained baseline changed.')
      const result = await wire.pull({ previous, base, dest })
      return { ...result, remote: dest, base, inputDigest: previous.digest }
    },
    async push({ local, expected, remoteDigest, stage, save }) {
      const { confirm } = ctx, next = randomUUID(), remote = remoteDir(next)
      const prior = previous ? (await manifestTree(state.head.base)).files : []
      const files = changes(prior, expected.files)
      const approval = await confirm?.([
        `Send ${previous ? 'changed files' : 'tracked working files'} to ${target} in ${scope.workspace}?`,
        `Checkout: ${repo} at ${expected.baseCommit}. No Git history or unrelated untracked files. Review for secrets.`,
        `Create ${remote} · tree ${expected.digest}`,
        'Stop remote writers first. Use this new directory for subsequent tasks; the old directory is retained.',
        ...(ctx.prepareWarm ? ['Watch this directory for up to five minutes and stage a private review after edits pause. This may delay idle suspension. No automatic local writes.'] : []),
        `Changes: ${JSON.stringify(files)}`,
      ].join('\n'))
      check(approval === true, 'Sync declined. No files sent.')
      signal?.throwIfAborted()
      const now = await captureLocal(repo, join(stage, 'recheck'), state.owned)
      check(canSendDelta({ manual: target.startsWith('m_'), approved: approval,
        remoteUnchanged: previous ? previous.digest === remoteDigest : remoteDigest === undefined,
        sameHead: now.baseCommit === expected.baseCommit && now.headDigest === expected.headDigest,
        sameIndex: !!expected.indexDigest && now.indexDigest === expected.indexDigest,
        sameTree: now.digest === expected.digest, active: !signal?.aborted,
      }), 'Checkout, index or remote changed during approval. No files sent.')
      await rm(join(stage, 'recheck'), { recursive: true })
      const head = { id: next, base: local, digest: expected.digest }
      publish(join(stage, 'upload.json'), { binding, previous, head })
      let result
      try {
        result = await wire.push({ previous, next, source: local, digest: expected.digest })
        check(result.digest === expected.digest)
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted()
        throw Error(`Sync upload not confirmed. Baseline unchanged. Do not use ${remote}. ${error.message}`)
      }
      const present = new Set(expected.files.map(f => f.path))
      save({ binding, scope: key, head, owned: state.owned.filter(p => present.has(p)), review: null })
      return { remote, transferredBytes: result.transferredBytes, changed: files, watchApproved: ctx.prepareWarm,
        summary: `${target} · uploaded ${result.transferredBytes} content bytes. Work in ${remote}\n` +
          (ctx.prepareWarm ? 'Watching for one quiet change, up to five minutes. /instabox detach to stop.' :
            `When remote edits stop: /instabox diff ${target}. Local files and index untouched.`) }
    },
  }
}

export function changes(before, after) {
  const map = rows => new Map(rows.map(f => [f.path, `${f.mode}:${f.sha256}`]))
  const a = map(before), b = map(after)
  return [...new Set([...a.keys(), ...b.keys()])].sort().filter(p => a.get(p) !== b.get(p))
    .map(p => `${a.has(p) ? b.has(p) ? 'M' : 'D' : 'A'} ${p}`)
}
