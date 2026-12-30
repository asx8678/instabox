import { readFileSync } from 'node:fs'

// Only this resolved recipe is eligible for the v1 clone gate. Personal
// packages (including executable extensions) remain manual-launch only.
const pins = { node: '24.24.0', pi: '1.12.0', fabric: '0.154.4', gdpWired: '0.75.1' }
const invalid = () => { throw Error('Invalid or missing clone probe evidence.') }

function challenge(spec, nonce) {
  if (!spec || Object.getPrototypeOf(spec) !== Object.prototype ||
      Reflect.ownKeys(spec).some(key => !['base', ...Object.keys(pins), 'size', 'packages'].includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(spec, key), 'value')) ||
      typeof nonce !== 'string' || !/^[a-f0-9]{32,64}$/.test(nonce)) invalid()
  const { base, packages, size } = spec
  if (typeof base !== 'string' || !/^agent-browser@[0-9][a-zA-Z0-9._-]{0,48}$/.test(base) ||
      Object.entries(pins).some(([key, value]) => spec[key] !== value) ||
      !Array.isArray(packages) || packages.length ||
      (size !== undefined && (typeof size !== 'string' || !/^[1-9]\d?x[1-9]\d{0,2}$/.test(size)))) invalid()
  return { version: 1, nonce, spec: { base, ...pins, packages: [], size } }
}

export function probeRecord(spec, nonce, inventoryDigest) {
  if (typeof inventoryDigest !== 'string' || !/^[a-f0-9]{64}$/.test(inventoryDigest)) invalid()
  return 'PIIB_CLONE ' + JSON.stringify({
    ...challenge(spec, nonce), platform: 'linux-x64', typescript: '5.9.3', profile: true,
    resources: true, host: true, fabricExec: true, policy: 'denied', inventoryDigest,
  }) + '\n'
}

export function parseCloneProbe(stdout, spec, nonce) {
  if (typeof stdout !== 'string' || stdout.length > 1024 || !stdout.startsWith('PIIB_CLONE ')) invalid()
  let record
  try { record = JSON.parse(stdout.slice('PIIB_CLONE '.length)) } catch { invalid() }
  if (stdout !== probeRecord(spec, nonce, record?.inventoryDigest)) invalid()
  return record
}

export function cloneProbeScript(spec, nonce) {
  const data = JSON.stringify(challenge(spec, nonce))
  const program = ['gdp-notice.mjs', 'clone-probe.mjs']
    .map(file => readFileSync(new URL('./remote/' + file, import.meta.url), 'utf8')).join('\n')
  if (Buffer.byteLength(program) > 32 * 1024 || /^PIIB_CLONE_NODE$/m.test(program)) invalid()
  // No profile sourcing, eval, login, package fetches or caller-supplied code.
  // Keep the evidence FD separate from all library output and raw diagnostics.
  return `set -euo pipefail
umask 077
[[ "$HOME" == /data/home ]]
cd "$HOME"
root="$HOME/.local/share/pi-instabox"
agent="$HOME/.pi/agent"
node="$root/node_modules/node-linux-x64/bin/node"
[[ -x "$node" && "$(/usr/bin/realpath "$node")" == "$node" ]]
IFS= read -r challenge <<'PIIB_CLONE_DATA'
${data}
PIIB_CLONE_DATA
exec /usr/bin/env -i HOME="$HOME" PI_OFFLINE=1 PI_CODING_AGENT_DIR="$agent" npm_config_offline=true \\
  PATH="$root/node_modules/.bin:$agent/npm/node_modules/.bin:$HOME/.local/bin:/usr/bin:/bin" \\
  /usr/bin/timeout -s KILL 90s "$node" --input-type=module - "$challenge" 3>&1 >/dev/null 2>&1 <<'PIIB_CLONE_NODE'
${program}
await runProbe(JSON.parse(process.argv[2]), pinnedGdpNotice)
PIIB_CLONE_NODE
`
}
