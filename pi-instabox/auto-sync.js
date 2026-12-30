import { canAutoStage } from './sync-policy.js'

// One directly observed completion -> at most one read-only diff. No local
// model, prompt parsing, approval callback, upload, VM wake or merge here.
export const autoEnabled = () => (process.env.PI_INSTABOX_AUTO_SYNC ?? '1') === '1'
const job = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export function autoSync({ synchronize, interactive, notify, failure, status }) {
  const readers = new Map()
  function stop(target) {
    for (const [key, entry] of readers) {
      if (target && key !== target) continue
      readers.delete(key)
      clearTimeout(entry.timer)
      entry.controller.abort()
    }
  }
  const enabled = ctx => autoEnabled() && interactive(ctx) && typeof ctx.cwd === 'string' && ctx.cwd.startsWith('/')

  async function stage(target, observation, ctx, signal, repo = ctx.cwd) {
    const manual = /^m_[\w-]{1,120}$/.test(target)
    if (!canAutoStage({ enabled: autoEnabled(), interactive: interactive(ctx), active: !signal.aborted,
      bound: typeof repo === 'string' && repo.startsWith('/') && repo === ctx.cwd,
      eligible: manual ? observation?.kind === 'manual' : job.test(target) && ['idle', 'sealed'].includes(observation?.kind),
      current: manual ? job.test(observation?.generation) : Number.isSafeInteger(observation?.revision) && observation.revision > 0,
    })) return
    const result = await synchronize({ action: 'diff', target }, { repo, signal, observation })
    if (!result.skipped && !signal.aborted && enabled(ctx) && ctx.cwd === repo)
      await notify(ctx, `Automatic review · ${result.summary}`, result.warning ? 'warning' : 'info')
  }

  function start(target, ctx, task) {
    stop(target)
    const controller = new AbortController(), repo = ctx.cwd, { signal } = controller
    const entry = { controller }
    readers.set(target, entry)
    const current = () => !signal.aborted && enabled(ctx) && ctx.cwd === repo && readers.get(target) === entry
    async function tick() {
      if (!current()) {
        if (readers.get(target) === entry) stop(target)
        return
      }
      try {
        const again = await task({ signal, repo, current })
        if (again && current()) return schedule()
      } catch (error) {
        if (current()) await failure(ctx, Error(`Automatic review stopped for ${target}. ${error.message} Use /instabox diff ${target}.`))
      }
      if (readers.get(target) === entry) readers.delete(target)
    }
    function schedule() {
      entry.timer = setTimeout(tick, 3000)
      entry.timer.unref?.()
    }
    schedule()
  }

  function follow(receipt, ctx) {
    if (!enabled(ctx) || !job.test(receipt?.target) || !Number.isSafeInteger(receipt.after) || receipt.after < 0) return
    const { target, kind, command, after } = receipt
    if (kind !== 'launch' && (!job.test(command) || !['continue', 'answer', 'close'].includes(kind))) return
    const deadline = Date.now() + 10 * 60_000
    let packages = 0
    start(target, ctx, async ({ signal, repo, current }) => {
      if (Date.now() >= deadline) throw Error(`Follow limit reached. /instabox attach ${target} to reconnect.`)
      const result = await status({ action: 'status', target }, { signal, repo })
      if (!current()) return
      const obs = result.observation
      if (!obs || result.stopFollowing) { await notify(ctx, result.summary); return }
      // A submitted follow-up can still see the *previous* turn's idle
      // state. Wait for this exact command to enter the durable journal.
      if (command) {
        const seen = obs.commands.find(c => c.id === command && c.kind === kind)
        if (!seen || obs.revision <= after) {
          if (result.terminal) throw Error('Command not confirmed at shutdown.')
          return true
        }
        if (['rejected', 'unknown', 'failed'].includes(seen.status)) throw Error('Command not accepted.')
        // A pending answer may still show the question it is resolving.
        if (kind === 'answer' && ['intent', 'dispatching'].includes(seen.status)) return true
      }
      if (obs.decision) { await notify(ctx, result.summary); return }
      if (obs.checkpoint) {
        const expected = { continue: 'settled', answer: 'observed', close: 'closed' }[kind]
        if (command && !obs.commands.some(c => c.id === command && c.kind === kind && c.status === expected))
          throw Error('Completion does not match the submitted command.')
        if (obs.checkpoint.revision !== obs.revision || (kind === 'close' && obs.checkpoint.kind !== 'sealed'))
          throw Error('Inconsistent completion revision or type.')
        await notify(ctx, result.summary)
        if (current()) await stage(target, obs.checkpoint, ctx, signal, repo)
        return
      }
      if (obs.packaging && ++packages <= 8) return true
      if (result.terminal) { await notify(ctx, result.summary, 'warning'); return }
      return true
    })
  }

  function watch(target, wait, ctx) {
    if (!enabled(ctx) || !/^m_[\w-]{1,120}$/.test(target) || typeof wait !== 'function') return
    start(target, ctx, async ({ signal, repo, current }) => {
      const note = await wait(signal)
      if (!current()) return
      if (note) await stage(target, note, ctx, signal, repo)
      else await notify(ctx, `${target} · automatic watch ended. Use /instabox diff ${target} for later edits.`)
    })
  }
  return { enabled, stage, follow, watch, stop, watching: target => readers.has(target) }
}
