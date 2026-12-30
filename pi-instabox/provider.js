import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

// whoami reports the account and its org, not the server. Pin the CLI's
// documented default or one unambiguous origin; never record URL credentials.
function server({ INSTABOX_SERVER, INSTABOX_API_URL }) {
  const origins = new Set()
  for (const value of [INSTABOX_SERVER, INSTABOX_API_URL]) {
    if (value === undefined) continue
    const url = typeof value === 'string' && URL.parse(value)
    if (
      !url ||
      (value !== url.origin && value !== url.origin + '/') ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw Error('Invalid InstaBox server origin.')
    origins.add(url.origin)
  }
  if (origins.size > 1) throw Error('Conflicting InstaBox server overrides.')
  return origins.values().next().value ?? 'https://api.instabox.sh'
}

// 75 and 124 can both be real job exits. Require the matching terminal
// record AND a normal CLI exit with the reported code, never a killed CLI.
function waitResult({ jobId, machineId }, data, err) {
  const code = err ? err.code : 0
  if (!err?.killed && !err?.signal && Number.isInteger(code) && code >= 0 && code <= 255 &&
      data?.status === 'exited' && data.jobId === jobId && data.exitCode === code &&
      (data.machineId === undefined || data.machineId === machineId) &&
      !('error' in data) && !data.timedOut && !data.truncated && !data.invalidUtf8)
    return { status: 'exited', jobId, exitCode: code }
  return { status: 'unknown' }
}

// A new task can land while InstaBox is still writing the suspended VM.
// Only repeat metadata reads, never a wake request or prompt. A passive
// viewer skips this wait and reports the intermediate state as-is.
export async function waitForPause(get, signal) {
  let vm = await get()
  for (const ms of [1000, 2000, 4000, 8000, 15000]) {
    if (vm?.state !== 'suspending' || vm.error) return vm
    await delay(ms, undefined, { signal })
    vm = await get()
  }
  if (vm?.state === 'suspending') throw Error('Workspace is still suspending. No resume or task sent; check status later.')
  return vm
}

// get --json may omit even nonempty selections. Verify the separate
// delivery record for this machine before creating, resuming or using it.
export async function cleanDelivery(cli, scope, vm) {
  const empty = v => Array.isArray(v) && !v.length
  const clean = row => ['secrets', 'secretNames', 'envSecrets', 'directSecrets', 'directSecretRefs']
    .every(k => row[k] === undefined || empty(row[k]))
  if (vm.vault !== false || !clean(vm)) return false
  const delivery = await cli(['secrets', 'show', vm.id, '--json'])
  return delivery && !delivery.error && clean(delivery) &&
    (delivery.machineId === undefined || delivery.machineId === vm.id) &&
    (delivery.orgId === undefined || delivery.orgId === scope.workspace) &&
    ['items', 'secrets', 'envSecrets', 'directSecrets'].every(k => empty(delivery[k]))
}

// Launch the installed CLI directly. Keep provider messages, package output and
// account data out of model context. Only parse machine-readable responses.
export function createProvider(bin = 'instabox', env = process.env) {
  const auth = [
    'INSTABOX_SERVER', 'INSTABOX_API_URL', 'INSTABOX_API_KEY', 'INSTABOX_CA_CERT', 'HOME', 'XDG_CONFIG_HOME',
  ].map((key) => [key, env[key]])
  const checkAuth = () => {
    if (auth.some(([key, value]) => env[key] !== value)) throw Error('InstaBox authentication changed.')
  }
  let endpoint, scope
  function invoke(args, { input = '', signal, timeout = 45_000 } = {}, wait) {
    signal?.throwIfAborted()
    if (endpoint) checkAuth()
    const verb = args[0] === 'snapshot' ? args.slice(0, 2).join(' ') : args[0]
    return new Promise((resolve, reject) => {
      const child = execFile(
        bin,
        args,
        {
          timeout,
          signal,
          encoding: 'buffer',
          maxBuffer: wait ? 512 * 1024 : 4 * 1024 * 1024,
          killSignal: 'SIGKILL',
          env: {
            ...env,
            ...(endpoint && { INSTABOX_SERVER: endpoint }),
            INSTABOX_NO_UPDATE_CHECK: '1',
            INSTABOX_NO_TELEMETRY: '1',
          },
        },
        (err, stdout) => {
          let data
          try {
            data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout))
          } catch {}
          if (err?.code === 'ENOENT')
            return reject(Error('Install the InstaBox CLI and run instabox login first.'))
          if (signal?.aborted) return reject(Error('Cancelled.'))
          if (wait) return resolve(waitResult(wait, data, err))
          if (err || !data || data.error) {
            if (verb === 'exec' && data?.exitCode === 42)
              return reject(Error('Builder has unexpected account files. Use a clean base image.'))
            if (verb === 'exec' && data?.exitCode === 43)
              return reject(
                Error('A command already exists in ~/.local/bin on the builder. Use a clean base image.')
              )
            // Accept only a fixed diagnostic label. Never surface raw builder stderr.
            if (verb === 'exec' && typeof input === 'string' && input.includes('PIIB_STEP_FAILED ') &&
                typeof data?.stderr === 'string' && Number.isInteger(data.exitCode) && data.exitCode > 0) {
              const stage = /^PIIB_STEP_FAILED (preflight|dependencies|extensions|gdp-skill|wrappers|protected-release|versions|gdp-verify|extension-verify)$/m.exec(data.stderr)
              if (stage) return reject(Error(`InstaBox builder failed at ${stage[1]} (exit ${data.exitCode}).`))
            }
            const code = data?.error?.code
            const reason =
              typeof code === 'string' && /^[a-z0-9_-]{1,64}$/.test(code)
                ? code
                : err?.killed
                  ? 'timeout'
                  : Number.isInteger(err?.code)
                    ? 'exit ' + err.code
                    : 'invalid response'
            const id = data?.error?.machineId
            const hint =
              typeof id === 'string' && /^m_[a-zA-Z0-9]+$/.test(id) && data.error.deleted !== true
                ? ' Check machine ' + id + ' in InstaBox.'
                : ''
            return reject(Error('InstaBox ' + verb + ' failed (' + reason + ').' + hint))
          }
          resolve(data)
        }
      )
      child.stdin.on('error', () => {}) // Child exit or cancellation is reported above.
      child.stdin.end(input)
    })
  }
  const run = (args, options) => invoke(args, options)
  run.waitJob = (args, { signal, timeout = 15_000 } = {}) => {
    if (args[0] !== 'jobs' || args[1] !== 'wait' || !args[2] || !args[3]) throw Error('Expected jobs wait.')
    return invoke(args, { signal, timeout }, { machineId: args[2], jobId: args[3] })
  }
  run.scope = async ({ signal } = {}) => {
    signal?.throwIfAborted()
    if (!endpoint) {
      checkAuth()
      endpoint = server(env)
    }
    const { userId, org, orgId } = await run(['whoami', '--json'], { signal })
    checkAuth()
    // Other memberships (workspaces) are not the org selected by --org.
    const workspace = org?.id
    // whoami can return a negative principal for an org API key. Require
    // explicit key auth and both org fields; never fold its ID into a user's.
    const keyAuth = typeof env.INSTABOX_API_KEY === 'string' && /^ibk_[A-Za-z0-9_-]+$/.test(env.INSTABOX_API_KEY)
    if (
      !Number.isSafeInteger(userId) ||
      userId === 0 || (userId < 0 && (!keyAuth || orgId !== workspace)) ||
      typeof workspace !== 'string' ||
      !/^(?:org|o)_[A-Za-z0-9_-]{1,120}$/.test(workspace) ||
      (orgId !== undefined && orgId !== workspace)
    )
      throw Error('Unknown or ambiguous InstaBox account or workspace.')
    const account = userId < 0 ? `api-key:${userId}` : String(userId)
    if (scope && (scope.account !== account || scope.workspace !== workspace))
      throw Error('InstaBox scope changed.')
    scope ??= Object.freeze({ endpoint, account, workspace })
    return scope
  }
  return run
}
