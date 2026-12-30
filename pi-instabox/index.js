import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { autoSync } from './auto-sync.js'
import { isTaskText } from './jobs.js'
import { routeMode, routeDecision } from './routing.js'
import { specification } from './remote/retry.mjs'
import { actions, help, manage } from './manager.js'

const jobID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const machineID = /^m_[\w-]{1,120}$/
const operationID = /^op_[\w-]{1,120}$/
const snapshotID = /^sn_[\w-]{1,120}$/
const name = /^[a-z][a-z0-9-]{0,23}$/
const jobActions = ['run', 'workspace', 'code', 'pickup', 'continue', 'close', 'status', 'jobs', 'attach', 'detach', 'steer', 'decisions', 'cancel', 'fetch']
const syncActions = ['sync', 'diff', 'conflicts', 'resolve', 'merge', 'undo']
const usage = `${help}
Coding · approval per job (J = job UUID):
/instabox code NAME [--warm|--autonomous] [--test] [--focus=src/,tests/] [task]
  --warm  reuse a scoped VM; --autonomous  dedicated VM with a DeepSeek proxy (no Mac after acceptance)
  --test  isolated Node, TypeScript and Python tests; --focus  select up to 128 files, 128 KiB JSON
/instabox route auto|remote NAME [same flags]  ·  route local  ·  route status
  --retry-pilot  use only with the supplied single-file fixture
/instabox pickup J  ·  reconnect without replaying a model call
Interactive diagnostics:
/instabox run NAME [task]  ·  one-shot; omit task for the editor
/instabox workspace NAME [task]  ·  10m idle pause, 2h expiry
/instabox continue J [task]  ·  reuse or wake the same workspace
/instabox resume J  ·  close J to finish before fetch
/instabox steer J <text>  ·  decisions J
Both job types:
/instabox jobs  ·  status J  ·  attach J  ·  detach
/instabox cancel J  ·  fetch J  ·  reconcile J`
const syncUsage = `Automatic review is for completed jobs, never automatic merge. Set PI_INSTABOX_AUTO_SYNC=0 before starting Pi to opt out.
Interactive sync (M = m_ machine ID, J = exact job UUID):
/instabox sync M|J  ·  synchronize a warm machine or review a job checkpoint
/instabox diff M|J  ·  review changes in an isolated local worktree
/instabox conflicts M|J  ·  list numbered conflicts
/instabox resolve M|J N local|remote|edited  ·  resolve conflict N in the worktree
/instabox merge M|J  ·  approve local integration
/instabox undo M|J  ·  restore the last local integration`

function task(text) {
  if (!isTaskText(text) || !text.isWellFormed() ||
      /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|(?:^|\s)@\S|\[(?:image|attachment)\b|data:image\/|file:\/\/|pi-clipboard-/i.test(text))
    throw Error('Use plain text (up to 16 KiB), without commands or attachments.')
  return text
}

// Flags are only parsed in the slash command's option prefix, never in an
// editor reply, clarification, receipt or ordinary chat message.
function codingRequest(target, text = '') {
  const flags = []
  let rest = text.trimStart()
  while (rest.startsWith('--') && rest !== '--retry-pilot') {
    const [flag] = /^\S+/.exec(rest)
    flags.push(flag)
    rest = rest.slice(flag.length).trimStart()
  }
  if (rest === '--retry-pilot' && flags.length) throw Error('Use --retry-pilot alone.')
  if (rest === '--retry-pilot') return { action: 'code', target, text: specification }
  const { mode, ...options } = routeMode(['remote', target, ...flags].join(' '))
  return { action: 'code', ...options, ...(rest && { text: task(rest) }) }
}

export function parse(line) {
  if (typeof line !== 'string') throw Error(usage)
  const routing = /^\s*route(?:\s+(.*))?$/s.exec(line)
  if (routing) return { action: 'route', ...routeMode(routing[1]) }
  // Consume exactly one separator after the identifier. The rest is data.
  const input = /^\s*(run|workspace|code|continue|steer)\s+(\S+)(?:\s(.*))?$/s.exec(line)
  if (input) {
    const [, action, target, text] = input
    const launch = action === 'run' || action === 'workspace' || action === 'code'
    if (!(launch ? name : jobID).test(target)) throw Error(usage)
    if (action === 'code') return codingRequest(target, text)
    if (action !== 'steer' && !text?.trim()) return { action, target }
    return { action, target, text: task(text) }
  }
  const [action = 'help', target, arg, ...extra] = line.trim().split(/\s+/).filter(Boolean)
  if (syncActions.includes(action)) {
    if (!machineID.test(target) && !jobID.test(target)) throw Error(usage)
    if (action !== 'resolve') {
      if (arg) throw Error(usage)
      return { action, target }
    }
    const number = Number(arg), [choice] = extra
    if (!/^[1-9]\d{0,15}$/.test(arg) || !Number.isSafeInteger(number) ||
        extra.length !== 1 || !['local', 'remote', 'edited'].includes(choice)) throw Error(usage)
    return { action, target, number, choice }
  }
  if (extra.length || (arg && action !== 'init' && action !== 'launch')) throw Error(usage)
  if (['help', 'recipes', 'list', 'machines', 'jobs', 'detach'].includes(action)) {
    if (target) throw Error(usage)
    return { action }
  }
  if (!target || (!actions.includes(action) && !jobActions.includes(action))) throw Error(usage)
  if (action === 'resume' && jobID.test(target)) return { action, target }
  if (jobActions.includes(action) || action === 'reconcile') {
    if (!jobID.test(target) && !(action === 'reconcile' && operationID.test(target))) throw Error(usage)
  } else if (['promote', 'delete', 'warm'].includes(action) || (action === 'launch' && target.startsWith('sn_'))) {
    if (!snapshotID.test(target)) throw Error(usage)
  } else if (['pause', 'resume', 'remove'].includes(action)) {
    if (!machineID.test(target)) throw Error(usage)
  } else if (!name.test(target)) throw Error(usage)
  if (action === 'init' && arg && !['pi', 'fabric'].includes(arg)) throw Error(usage)
  if (action === 'launch' && arg && (!/^\d+$/.test(arg) || +arg < 10 || +arg > 1440))
    throw Error('Lifetime must be 10–1440 whole minutes.')
  return { action, target, ...(arg ? (action === 'init' ? { preset: arg } : { minutes: Number(arg) }) : {}) }
}

function safe(message) {
  const plain = typeof message === 'string' && stripVTControlCharacters(message.toWellFormed())
  if (!plain || !plain.trim()) throw Error('Missing InstaBox message.')
  return plain.replace(
    /[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\u2028\u2029]/gu,
    c => `\\u{${c.codePointAt(0).toString(16)}}`
  )
}

// Never silently omit part of an approval (including terminal control sequences).
function preview(message) {
  if (typeof message !== 'string' || Buffer.byteLength(message) > 256 * 1024 || safe(message) !== message)
    throw Error('Cannot display the complete approval safely. No approval sent.')
  return message
}

async function notify(ctx, message, level = 'info') {
  if (await ctx.ui.notify(safe(message), level) === false) throw Error('Display unavailable.')
}

async function reportFailure(ctx, error) {
  try {
    const message = safe(error?.message || 'InstaBox request failed.').slice(0, 2048)
    await notify(ctx, /\b(?:authorization|bearer|api[_-]?key|password|token|secret)\s*[:= ]/i.test(message)
      ? 'InstaBox error withheld: possibly sensitive details.' : message, 'error')
  } catch { /* A closed UI must not turn a command into a local prompt or an unhandled rejection. */ }
}

// Pi RPC also reports hasUI. It is not an interactive operator terminal.
function interactive(ctx) {
  return ctx.mode === 'tui' && ctx.hasUI === true && typeof ctx.ui?.notify === 'function' &&
    (ctx.source === undefined || ctx.source === 'interactive')
}

function attached(ctx) {
  return [ctx.images, ctx.attachments].some(items => items != null && (!Array.isArray(items) || items.length > 0))
}

function canApprove(ctx) {
  return interactive(ctx) && typeof ctx.ui.confirm === 'function' && !attached(ctx)
}

function ui(ctx, signal, operator = false, report) {
  const available = () => !signal?.aborted && (operator ? canApprove(ctx) :
    ctx.hasUI === true && typeof ctx.ui?.confirm === 'function')
  return {
    signal,
    progress: report ?? (message => {
      if (!signal?.aborted && (!operator || interactive(ctx))) void notify(ctx, message).catch(() => {})
    }),
    confirm: available()
      ? async message => {
          if (!available()) return false
          const answer = await ctx.ui.confirm('Pi InstaBox', preview(message), { signal })
          return answer === true && available()
        }
      : undefined,
  }
}

function display(r) {
  if (r.help) return r.help
  if (r.recipes) return r.recipes.join('  ·  ')
  if (r.snapshots)
    return (
      r.snapshots.map(s => [s.recipe, s.status, s.id, s.saved, s.stage,
        s.id === r.previousPromoted?.id ? '(previous)' : '',
        s.imageDigest && `imageDigest: ${s.imageDigest}`].filter(Boolean).join('  ')).join('\n') ||
      'No saved snapshots for this selection.'
    )
  if (r.machines)
    return [
      ...r.machines.map((v) => `${v.id}  ${v.recipe}  ${v.role}  ${v.state}  ${v.deleteAt || ''}`),
      ...r.unresolved.map((op) => `${op.phase}  /instabox reconcile ${op.id}`),
    ].join('\n') || 'No managed VMs.'
  return JSON.stringify(r, null, 2)
}

async function invokeLive(request, options) {
  const { live } = await import('./live.js')
  options.signal.throwIfAborted()
  return live(request, options)
}

export function registerControls(pi, invoke = invokeLive, manual = manage, synchronize) {
  const viewerId = randomUUID()
  let session = new AbortController(), viewer, pending = Promise.resolve()
  let route, routing, generation = 0
  const callSync = async (request, options) => {
    const sync = synchronize ?? (await import('./sync.js')).sync
    options.signal.throwIfAborted()
    return sync(request, options)
  }
  const auto = autoSync({ synchronize: callSync, interactive: canApprove, notify, failure: reportFailure, status: invoke })
  function detach() {
    if (!viewer) return
    clearTimeout(viewer.timer)
    viewer.abort()
    viewer = undefined
  }
  function shutdown() {
    generation++
    route = routing = undefined
    auto.stop()
    detach()
    session.abort()
  }
  function reset() { shutdown(); session = new AbortController() }
  pi.on?.('session_shutdown', shutdown)
  pi.on?.('session_before_switch', reset)
  pi.on?.('session_start', reset)
  pi.on?.('agent_settled', event => { if (event.aborted) { detach(); auto.stop() } })

  async function show(request, ctx, signal, previous) {
    if (!interactive(ctx)) throw Error('Operator terminal unavailable.')
    const repo = ctx.cwd
    const result = await invoke(request, {
      ...ui(ctx, signal, true), repo, viewerId, autoReview: auto.enabled(ctx),
      operatorActive: () => canApprove(ctx) && !signal.aborted && ctx.cwd === repo,
      async clarify(job, question) {
        const active = () => !signal.aborted && canApprove(ctx) && ctx.cwd === repo
        if (!active() || typeof ctx.ui.editor !== 'function' || !jobID.test(job)) return
        const prompt = preview(`Job ${job} · untrusted Main question (never provide secrets)\n${question}`)
        const answer = await ctx.ui.editor(prompt)
        if (!active() || !answer?.trim()) return
        if (Buffer.byteLength(task(answer)) > 1200) throw Error('Clarification limit: 1200 UTF-8 bytes.')
        const message = `${prompt}\nSend the following clarification to InstaBox and both child models?\n${JSON.stringify(answer)}`
        if (await ctx.ui.confirm('Pi InstaBox', preview(message), { signal }) === true && active()) return answer
      },
      async decide(message) {
        if (signal.aborted || !interactive(ctx)) return
        const answer = await ctx.ui.select(`Pi InstaBox\n${preview(message)}`, ['Deny', 'Allow once'], { signal })
        if (!signal.aborted && interactive(ctx) && (answer === 'Deny' || answer === 'Allow once'))
          return answer === 'Allow once'
      },
    })
    signal.throwIfAborted()
    if (previous === undefined || result.terminal || (result.followKey ?? result.summary) !== previous) {
      await notify(ctx, result.summary, result.warning ? 'warning' : 'info')
      signal.throwIfAborted()
      await result.displayed?.()
    }
    const note = result.observation?.checkpoint
    const target = request.action === 'code' ? result.target : request.target
    if (!auto.watching(target) && auto.enabled(ctx) && !signal.aborted) {
      if (note) await auto.stage(target, note, ctx, signal, repo)
      else if (request.action === 'attach' && result.observation?.packaging)
        auto.follow({ target: request.target, after: 0, kind: 'launch' }, ctx)
    }
    return result
  }

  async function attach(request, ctx, command) {
    detach()
    const current = viewer = new AbortController()
    const { signal } = current
    let previous
    // Serialize even across reattachment while an old provider read is winding down.
    function follow() {
      pending = pending.then(async () => {
        if (signal.aborted) return
        try {
          const result = await show(request, ctx, signal, previous)
          if (signal.aborted) return
          if (result.terminal || result.stopFollowing) return detach()
          previous = result.followKey ?? result.summary
          current.timer = setTimeout(follow, 3000)
          current.timer.unref?.()
        } catch (error) {
          if (signal.aborted) return
          detach()
          await reportFailure(ctx, error)
        }
      })
      return pending
    }
    // The slash signal belongs to the initial read, not to the subscription.
    const abort = () => { if (viewer === current) detach() }
    command.addEventListener('abort', abort, { once: true })
    try { await follow() } finally { command.removeEventListener('abort', abort) }
  }

  if (pi.registerTool) registerLegacyTool(pi, manual)
  async function submit(request, ctx, signal) {
    const result = await show(request, ctx, signal)
    if (!signal.aborted && result.follow && auto.enabled(ctx)) {
      auto.follow(result.follow, ctx)
      await notify(ctx, `Following ${result.follow.target} for automatic review. /instabox detach stops local monitoring.`)
    }
  }

  // No disk preference or silent local fallback. Once claimed, even an
  // operator decline or ambiguous launch consumes this input exactly once.
  pi.on?.('input', async (event, ctx) => {
    if (!route || !interactive(ctx) || event?.source !== 'interactive') return { action: 'continue' }
    const { config, repo } = route
    const choice = routeDecision(config, event)
    if (choice === 'local') return { action: 'continue' }
    const claim = Symbol()
    try {
      if (choice !== 'remote' || !canApprove(ctx)) throw Error('Remote routing requires plain text and an interactive approval. Nothing sent.')
      if (repo !== ctx.cwd) throw Error('Project changed. Choose a route for this project. Nothing sent.')
      if (routing) throw Error('A routed request is already active. Nothing sent.')
      routing = claim
      const { mode, ...options } = config
      const signal = ctx.signal ? AbortSignal.any([session.signal, ctx.signal]) : session.signal
      signal.throwIfAborted()
      await submit({ action: 'code', ...options, text: task(event.text) }, ctx, signal)
    } catch (error) {
      await reportFailure(ctx, error)
    } finally {
      if (routing === claim) routing = undefined
    }
    return { action: 'handled' }
  })

  pi.registerCommand('instabox', {
    description: 'Manage InstaBox templates, coding, routing and diagnostic jobs. Try /instabox help',
    async handler(args, ctx) {
      try {
        const request = parse(args)
        const { action, target } = request
        const job = jobActions.includes(action) || (['reconcile', 'resume'].includes(action) && jobID.test(target))
        const signal = ctx.signal ? AbortSignal.any([session.signal, ctx.signal]) : session.signal
        signal.throwIfAborted()
        if (action === 'route') {
          if (!canApprove(ctx) || typeof ctx.cwd !== 'string' || !isAbsolute(ctx.cwd)) throw Error('Use an interactive project terminal.')
          const { action: _, ...config } = request
          if (config.mode === 'status') return await notify(ctx, `Routing: ${route ? JSON.stringify(route.config) : 'local'}`)
          const version = ++generation, repo = ctx.cwd
          if (config.mode === 'local') {
            route = undefined
            return await notify(ctx, 'Routing: local. Existing jobs are unchanged.')
          }
          const message = `Route ${config.mode === 'auto' ? 'coding requests' : 'all plain tasks'} in this session to InstaBox?\n` +
            `Project: ${repo}\nSettings: ${JSON.stringify(config)}\nEach job still needs approval. Declined or failed requests are not sent locally. /instabox route local disables routing.`
          if (await ui(ctx, signal, true).confirm(message) !== true || signal.aborted || generation !== version || ctx.cwd !== repo) return
          route = { config, repo }
          return await notify(ctx, `Routing: ${config.mode} → ${target}. /instabox route local to disable.`)
        }
        const syncing = syncActions.includes(action)
        const operator = syncing || action === 'promote' || action === 'warm'
        if (job || operator) {
          const needsConfirm = operator || ['run', 'workspace', 'code', 'pickup', 'continue', 'close', 'resume', 'cancel'].includes(action)
          if (!interactive(ctx) || (needsConfirm && typeof ctx.ui.confirm !== 'function') ||
              (action === 'decisions' && typeof ctx.ui.select !== 'function'))
            throw Error('Use an interactive Pi terminal for this command.')
          if (attached(ctx)) throw Error('Attachments are not supported.')
        }
        if (syncing) {
          const repo = ctx.cwd
          if (typeof repo !== 'string' || !isAbsolute(repo)) throw Error('Open a local project first.')
          if (signal.aborted || !canApprove(ctx)) return
          if (action === 'diff' || action === 'sync') auto.stop(target)
          const result = await callSync(request, { ...ui(ctx, signal, true), repo })
          if (!signal.aborted && interactive(ctx)) await notify(ctx, result.summary, result.warning ? 'warning' : 'info')
          return
        }
        if (action === 'detach') {
          detach()
          auto.stop()
          return await notify(ctx, 'Viewer and automatic sync detached. No job was stopped.')
        }
        if (action === 'attach') return await attach(request, ctx, signal)
        if (['run', 'workspace', 'code', 'continue'].includes(action) && request.text === undefined) {
          if (typeof ctx.ui.editor !== 'function') throw Error('Task editor unavailable.')
          const text = await ctx.ui.editor(`Remote ${action === 'code' ? 'coding' : 'diagnostic'} task · ${target}`)
          if (text === undefined || signal.aborted) return
          request.text = task(text)
        }
        if (job) return await submit(request, ctx, signal)
        const result = await manual(request, { ...ui(ctx, signal, operator), ...(action === 'warm' && { repo: ctx.cwd }) })
        const message = result.help ? (canApprove(ctx) ? `${usage}\n${syncUsage}` : usage) : display(result)
        if (!signal.aborted) await notify(ctx, message, result.warning ? 'warning' : 'info')
        if (action === 'warm' && machineID.test(result.machine) && result.workspace && auto.enabled(ctx) && !signal.aborted) {
          const target = result.machine, repo = ctx.cwd
          auto.stop(target)
          const options = { ...ui(ctx, signal, true), repo, prepareWarm: true }
          let prepared
          try { prepared = await callSync({ action: 'sync', target }, options) }
          catch (error) {
            if (!signal.aborted && canApprove(ctx)) await reportFailure(ctx,
              Error(`Workspace ${target} remains available. Automatic file setup stopped: ${error.message}`))
            return
          }
          if (signal.aborted || !canApprove(ctx) || ctx.cwd !== repo) return
          await notify(ctx, prepared.summary, prepared.warning ? 'warning' : 'info')
          if (!prepared.watch || signal.aborted || !auto.enabled(ctx)) return
          if (!prepared.watchApproved && await options.confirm?.(
            `Watch ${prepared.remote} on ${target} for up to five minutes and stage a private review after edits pause? This can delay idle suspension.`) !== true) return
          if (!signal.aborted && ctx.cwd === repo) auto.watch(target, prepared.watch, ctx)
        }
      } catch (error) {
        await reportFailure(ctx, error)
      }
    },
  })
}

// Explicit legacy allowlist. A manager action is not automatically a model capability.
const toolActions = ['help', 'recipes', 'init', 'plan', 'build', 'list', 'check', 'launch',
  'machines', 'pause', 'resume', 'remove', 'delete', 'reconcile', 'doctor']
const toolHelp = help.split('\n').filter(line => !/^\/instabox (promote|warm) /.test(line)).join('\n')

export default function instaboxExtension(pi) {
  registerControls(pi)
}

function registerLegacyTool(pi, manual) {
  pi.registerTool({
    name: 'instabox',
    label: 'InstaBox',
    description:
      'Plan, build or launch a versioned InstaBox Linux VM template. Read help for actions. Never infer approval. Mutating cloud calls require interactive confirmation and may incur charges. Launch creates a temporary VM with no model credentials.',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: [...toolActions] },
        target: { type: 'string', description: 'Recipe name, managed snapshot (sn_), machine (m_) or operation (op_) ID.' },
        minutes: {
          type: 'integer',
          minimum: 10,
          maximum: 1440,
          description: 'Launch lifetime in minutes, default 60. Files are then deleted.',
        },
        preset: { type: 'string', enum: ['pi', 'fabric'], description: 'For init only. Default fabric.' },
      },
      required: ['action'],
    },
    async execute(_id, params, signal, update, ctx) {
      const { action, target, minutes, preset } = params
      if (!toolActions.includes(action) || (action === 'reconcile' && (typeof target !== 'string' || !operationID.test(target))))
        throw Error('Unsupported InstaBox tool action or operation ID.')
      const report = (text) => update?.({ content: [{ type: 'text', text }], details: { stage: text } })
      let result
      try {
        result = await manual({ action, target, minutes, preset }, ui(ctx, signal, false, report))
      } catch (error) {
        if (error.message === help) throw Error(toolHelp)
        throw error
      }
      if (result.help) result = { help: toolHelp }
      return { content: [{ type: 'text', text: display(result) }], details: result }
    },
  })
}
