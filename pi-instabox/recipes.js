import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseInstall } from './release.js'

const builtins = fileURLToPath(new URL('./recipes/', import.meta.url))
const presets = ['pi', 'fabric']
const version = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/
const pkgName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const namePattern = /^[a-z][a-z0-9-]{0,23}$/
export function nameOf(name) {
  if (typeof name !== 'string' || !namePattern.test(name))
    throw Error('Use a lowercase recipe name of 1–24 letters, digits or hyphens, beginning with a letter.')
  return name
}

export function recipeNames(home) {
  const dir = join(home, 'recipes')
  return [
    ...presets,
    ...(existsSync(dir)
      ? readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => f.slice(0, -5))
          .filter((n) => namePattern.test(n) && !presets.includes(n))
          .sort()
      : []),
  ]
}

export function initRecipe(home, name, preset = 'fabric') {
  nameOf(name)
  if (presets.includes(name) || !presets.includes(preset))
    throw Error('Use a new name and either pi or fabric as the preset.')
  const dir = join(home, 'recipes')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dest = join(dir, name + '.json')
  writeFileSync(dest, readFileSync(join(builtins, preset + '.json')), { flag: 'wx', mode: 0o600 })
  return { recipe: name, edit: dest }
}

export function validate(r) {
  if (
    !r ||
    typeof r !== 'object' ||
    Array.isArray(r) ||
    Object.keys(r).some((k) => !['base', 'node', 'pi', 'fabric', 'gdpWired', 'packages', 'size'].includes(k))
  ) {
    throw Error('Unexpected recipe fields. Use base, node, pi, fabric, gdpWired, packages and size.')
  }
  if (
    typeof r.base !== 'string' ||
    !/^(agent-browser|minimal|universal)(@[0-9][a-zA-Z0-9._-]{0,48})?$/.test(r.base)
  ) {
    throw Error('Choose agent-browser, universal or minimal, optionally pinned with @VERSION.')
  }
  for (const k of ['node', 'pi', 'fabric', 'gdpWired']) {
    if ((k === 'fabric' || k === 'gdpWired') && r[k] === undefined) continue
    if (typeof r[k] !== 'string' || !version.test(r[k])) throw Error(k + ' must be an exact x.y.z version.')
  }
  if (Number(r.node.split('.')[0]) < 24) throw Error('This builder needs Node 24 or later.')
  if (r.size !== undefined && (typeof r.size !== 'string' || !/^[1-9]\d?x[1-9]\d{0,2}$/.test(r.size))) {
    throw Error('Use VCPUs x GiB, e.g. 4x8, or omit size for the provider default.')
  }
  if (!Array.isArray(r.packages) || r.packages.length > 20)
    throw Error('packages must be an array of at most 20 pinned npm packages.')
  const seen = new Set(['pi-fabric', '@earendil-works/pi-coding-agent', 'gdp-wired', 'node-linux-x64'])
  for (const spec of r.packages) {
    if (typeof spec !== 'string' || spec.length > 160) throw Error('Expected a pinned npm package.')
    const i = spec.lastIndexOf('@'),
      name = spec.slice(0, i)
    if (i <= 0 || !pkgName.test(name) || !version.test(spec.slice(i + 1)) || seen.has(name))
      throw Error('Pi packages must be unique and pinned to name@x.y.z.')
    seen.add(name)
  }
  return {
    base: r.base,
    node: r.node,
    pi: r.pi,
    fabric: r.fabric,
    gdpWired: r.gdpWired,
    packages: r.packages,
    size: r.size,
  }
}

const typescript = '5.9.3'
const skillCommit = 'cf12bcd6fd2a68d0200040a2ab0567f8c2f69838'
export const gdpSkillFiles = Object.freeze([
  'SKILL.md',
  ...['frontier-rust-and-bridge', 'gdp-ts', 'lean-handoff', 'multi-rule-and-tables',
    'reading-verdicts', 'rust-native', 'shipping', 'ts-workflows', 'where-it-fits', 'writing-rules']
    .map(name => 'references/' + name + '.md'),
])

// Match only the canonical record produced by this verifier, including every required digest.
export function parseGdpEvidence(stdout, gdpWired) {
  const invalid = () => { throw Error('Missing or invalid GDP-wired verification evidence.') }
  if (typeof stdout !== 'string' || typeof gdpWired !== 'string' || !version.test(gdpWired)) invalid()
  const lines = stdout.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  const end = lines.pop(), marker = lines.pop()
  if (end !== 'PIIB_VERIFIED' || !marker?.startsWith('PIIB_GDP ') || marker.length > 2048 ||
      lines.some(line => /^PIIB_(GDP|VERIFIED)/.test(line))) invalid()
  let skill
  try { skill = JSON.parse(marker.slice('PIIB_GDP '.length)).skill } catch { invalid() }
  if (!['unknown', skillCommit].includes(skill?.source)) invalid()
  const files = {}
  for (const file of gdpSkillFiles) {
    const digest = skill.files?.[file]
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) invalid()
    files[file] = digest
  }
  const record = { gdpWired, typescript, positive: 'proven', broken: 'refuted', skill: { source: skill.source, files } }
  if (marker !== 'PIIB_GDP ' + JSON.stringify(record)) invalid()
  return record
}

// Inspect the skill Pi actually enables, including skills provided by packages.
const inspectSkill = `import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent'
${readFileSync(new URL('./remote/gdp-notice.mjs', import.meta.url), 'utf8')}
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const agentDir = process.env.PI_CODING_AGENT_DIR
const loader = new DefaultResourceLoader({ cwd: process.env.HOME, agentDir, noExtensions: true })
await loader.reload()
const {skills, diagnostics} = loader.getSkills()
const matches = skills.filter(s => s.name === 'gdp-wired')
const issues = diagnostics.filter(d => d.collision?.name === 'gdp-wired' || d.path?.split('/').includes('gdp-wired'))
const [skill] = matches
if (matches.length > 1 || (!skill && issues.length)) throw Error('Conflicting or invalid GDP-wired skill')
const receipt = 'gdp-skill.json'
function inspect(source) {
  if (!skill || skill.disableModelInvocation) throw Error('GDP-wired skill is absent or disabled')
  if (skill.filePath && skill.filePath !== join(skill.baseDir, 'SKILL.md')) throw Error('Unexpected GDP-wired entry')
  if (source !== 'unknown' && (source !== '${skillCommit}' || skill.baseDir !== join(agentDir, 'skills/gdp-wired')))
    throw Error('Unexpected GDP-wired skill source')
  const files = {}
  for (const file of ${JSON.stringify(gdpSkillFiles)}) {
    const path = join(skill.baseDir, file), entry = lstatSync(path)
    if (!entry.isFile() || !entry.size) throw Error('Incomplete GDP-wired skill')
    files[file] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  if (issues.length && (source !== '${skillCommit}' ||
      !pinnedGdpNotice(issues, skill, join(agentDir, 'skills/gdp-wired/SKILL.md'), files['SKILL.md'])))
    throw Error('Conflicting or invalid GDP-wired skill')
  return { source, files }
}`

// Only an explicit absence (not a failed loader) permits the pinned fallback. Record
// the origin outside the skill tree, before verification re-hashes the enabled copy.
const installSkill = `(
  cd "$root" || exit 1
  inspect_skill() {
    PI_OFFLINE=1 node --input-type=module - "$1" <<'PIIB_SKILL'
${inspectSkill}
const source = process.argv[2]
if (!skill && source === 'unknown') console.log('absent')
else {
  writeFileSync(receipt, JSON.stringify(inspect(source)), { flag: 'wx' })
  console.log('present')
}
PIIB_SKILL
  }
  status=$(inspect_skill unknown)
  if [ "$status" = absent ]; then
    skills="$PI_CODING_AGENT_DIR/skills"
    mkdir -p "$skills"
    mkdir "$skills/gdp-wired"
    curl -fsSL --retry 2 --max-time 90 'https://codeload.github.com/monotykamary/gdp-wired/tar.gz/${skillCommit}' |
      tar -xz -C "$skills/gdp-wired" --strip-components=3 'gdp-wired-${skillCommit}/skills/gdp-wired/'
    status=$(inspect_skill '${skillCommit}')
  fi
  test "$status" = present
)`

function verifyGdp(gdpWired) {
  return `test "$(node -p "require('$root/node_modules/gdp-wired/package.json').version")" = '${gdpWired}'
test -x "$root/node_modules/.bin/gdp-wired"
test "$(node -p "require('$root/node_modules/typescript/package.json').version")" = '${typescript}'
(
  cd "$root"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  sample="$tmp/bounded.ts"
  cat > "$sample" <<'PIIB_LAW'
// gdp: law bounded: result <= limit
export function bounded(value: number, limit: number): number {
  return Math.min(value, limit)
}
PIIB_LAW
  "$HOME/.local/bin/gdp-wired" check "$sample" --no-propose --json > "$tmp/pass.json"
  sed 's/return Math.min(value, limit)/return value/' "$sample" > "$tmp/uncapped.ts"
  status=0
  "$HOME/.local/bin/gdp-wired" check "$tmp/uncapped.ts" --no-propose --json > "$tmp/fail.json" || status=$?
  test "$status" = 1
  node --input-type=module - "$tmp" <<'PIIB_CONTROLS'
import { readFileSync } from 'node:fs'
import { fun, min, nat, proveDecision, yes } from 'gdp-wired'
function check(file, code, verdict) {
  const { exit, rules } = JSON.parse(readFileSync(process.argv[2] + '/' + file, 'utf8'))
  const rule = rules?.[0], law = rule?.laws?.[0]
  if (exit !== code || !Array.isArray(rules) || rules.length !== 1 || rule?.ok !== true ||
      rule.entry !== 'bounded' || !Array.isArray(rule.laws) || rule.laws.length !== 1 ||
      law?.name !== 'bounded' || law.expr !== 'result <= limit' || law.verdict !== verdict)
    throw Error('Unexpected GDP-wired TypeScript control verdict')
  return law
}
const positive = check('pass.json', 0, 'proven'), negative = check('fail.json', 1, 'broken')
if (positive.scope !== 'decision' || positive.assumes?.length || !Array.isArray(negative.run) || !negative.run.length)
  throw Error('Incomplete GDP-wired TypeScript control evidence')

// Check the same bound on naturals. Drop the cap, require SAT and replay the witness.
const model = cap => fun('bounded').inputs({ value: nat, limit: nat })
  .returns(({ value, limit }) => ({ result: cap(value, limit) }))
const prove = fn => proveDecision(fn.law('bounded', () => yes, ({ result }, { limit }) => result.atMost(limit)))
const bounded = model(min), broken = model(value => value)
const proof = prove(bounded)
if (proof.proven !== true || proof.checked !== true || proof.assumes) throw Error('GDP-wired proof unchecked')
const refusal = prove(broken), w = refusal.witness
if (refusal.proven !== false || refusal.stuck !== 'sat' || !w ||
    ![w.value, w.limit].every(n => Number.isSafeInteger(n) && n >= 0) ||
    broken.run(w).result !== w.value || w.value <= w.limit || bounded.run(w).result !== Math.min(w.value, w.limit))
  throw Error('GDP-wired failed to refute the broken control')
PIIB_CONTROLS
)
gdp_evidence=$(
  cd "$root" || exit 1
  node --input-type=module <<'PIIB_EVIDENCE'
${inspectSkill}
const saved = readFileSync(receipt, 'utf8')
const current = inspect(JSON.parse(saved).source)
if (JSON.stringify(current) !== saved) throw Error('GDP-wired skill changed during build')
console.log(JSON.stringify({gdpWired:'${gdpWired}', typescript:'${typescript}', positive:'proven', broken:'refuted', skill:current}))
PIIB_EVIDENCE
)`
}

// No arbitrary shell fragments are accepted. Only validated names and versions
// enter this fixed script. No local dotfiles or login files are uploaded.
export function scripts(recipe) {
  const r = validate(recipe)
  const packages = [...(r.fabric ? ['pi-fabric@' + r.fabric] : []), ...r.packages]
  // A failed foreground command loses its history when the builder is removed.
  // Emit a fixed label, never the command, package output or environment.
  const step = name => r.fabric ? `piib_step=${name}\n` : ''
  const diagnostics = r.fabric ? `set -E
piib_step=preflight
trap 'printf "PIIB_STEP_FAILED %s\\n" "$piib_step" >&2' ERR
` : ''
  const prefix = `set -euo pipefail
${diagnostics}umask 077
cd "$HOME"
root="$HOME/.local/share/pi-instabox"
export PATH="$root/node_modules/.bin:$HOME/.pi/agent/npm/node_modules/.bin:$HOME/.local/bin:$PATH"
export PI_CODING_AGENT_DIR="$HOME/.pi/agent"
export npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false
export npm_config_update_notifier=false
check_clean() {
  for f in .pi/agent/auth.json .codex/auth.json .claude/.credentials.json .config/gh/hosts.yml .npmrc .netrc .git-credentials .aws/credentials .reflex/creds .reflex/link .local/share/tailscale; do
    if [ -e "$HOME/$f" ] || [ -L "$HOME/$f" ]; then echo "Unexpected account state" >&2; exit 42; fi
  done
}
check_clean`
  const install = `${prefix}
test "$(uname -m)" = x86_64
mkdir -p "$root" "$HOME/.local/bin"
${step('dependencies')}npm install --prefix "$root" --ignore-scripts --prefer-offline --no-audit --no-fund --save-exact 'node-linux-x64@${r.node}' '@earendil-works/pi-coding-agent@${r.pi}'${r.fabric ? " 'pyodide@0.29.3'" : ''}${r.gdpWired ? " 'gdp-wired@" + r.gdpWired + "' 'typescript@" + typescript + "'" : ''}
hash -r
test "$(node -p 'process.versions.node')" = '${r.node}'
${step('extensions')}${packages.map((spec) => "pi install --no-approve 'npm:" + spec + "'").join('\n')}
${r.gdpWired ? step('gdp-skill') + installSkill + '\n' : ''}${step('wrappers')}for entry in pi${r.fabric ? ' pi-fabric' : ''}${r.gdpWired ? ' gdp-wired' : ''}; do
  wrapper="$HOME/.local/bin/$entry"
  test ! -e "$wrapper" && test ! -L "$wrapper" || exit 43
  printf '%s\\n' '#!/bin/sh' 'export PATH="$HOME/.local/share/pi-instabox/node_modules/.bin:$HOME/.pi/agent/npm/node_modules/.bin:$PATH"' "exec $entry \\"\\$@\\"" > "$wrapper"
  chmod 700 "$wrapper"
done
printf '\\n%s\\n' 'export PATH="$HOME/.local/share/pi-instabox/node_modules/.bin:$HOME/.pi/agent/npm/node_modules/.bin:$HOME/.local/bin:$PATH"' >> "$HOME/.profile"
check_clean${r.fabric ? '\n' + step('protected-release') + releaseInstall() : ''}
echo PIIB_INSTALLED`
  const verify = `${prefix}
${step('versions')}export PI_OFFLINE=1
test "$(node -p 'process.versions.node')" = '${r.node}'
test "$("$HOME/.local/bin/pi" --version)" = '${r.pi}'
${r.gdpWired ? step('gdp-verify') + verifyGdp(r.gdpWired) : ''}
${step('extension-verify')}${packages
  .map((spec) => {
    const idx = spec.lastIndexOf('@')
    return `test "$(node -p "require('./.pi/agent/npm/node_modules/${spec.slice(0, idx)}/package.json').version")" = '${spec.slice(idx + 1)}'`
  })
  .join('\n')}
${
  r.fabric
    ? `test "$("$HOME/.local/bin/pi-fabric" --version)" = '${r.fabric}'
pi list --no-approve | grep -F 'npm:pi-fabric@${r.fabric}' >/dev/null`
    : ''
}
check_clean${r.gdpWired ? '\necho "PIIB_GDP $gdp_evidence"' : ''}
echo PIIB_VERIFIED`
  return { install, verify }
}

export function plan(home, name) {
  nameOf(name)
  const path = join(presets.includes(name) ? builtins : join(home, 'recipes'), name + '.json')
  if (!existsSync(path)) throw Error('Unknown recipe. Use /instabox recipes or /instabox init NAME.')
  const recipe = validate(JSON.parse(readFileSync(path, 'utf8')))
  const digest = createHash('sha256')
    .update(JSON.stringify({ recipe, ...scripts(recipe) }))
    .digest('hex')
  return { name, recipe, digest }
}
