import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gdpSkillFiles, parseGdpEvidence, scripts, plan } from '../recipes.js'
import { pinnedGdpNotice } from '../remote/gdp-notice.mjs'

test('only the exact pinned GDP skill qualifies for the advisory description warning', () => {
  const path = '/fixture/skills/gdp-wired/SKILL.md'
  const skill = { filePath: path, disableModelInvocation: false }
  const digest = 'ae634b77057da65dcb816f4a38cc4c0be28f6a943ca8103655ecb102fe62e99d'
  const d = { type: 'warning', path, message: 'description exceeds 1024 characters (1210)' }
  assert.ok(pinnedGdpNotice([d], skill, path, digest))
  for (const change of [{ type: 'error' }, { message: 'invalid skill' }, { path: '/other/SKILL.md' },
    { collision: { name: 'gdp-wired' } }]) {
    assert.equal(pinnedGdpNotice([{ ...d, ...change }], skill, path, digest), false)
  }
  assert.equal(pinnedGdpNotice([d, d], skill, path, digest), false)
  assert.equal(pinnedGdpNotice([d], skill, path, 'b'.repeat(64)), false)
  assert.equal(pinnedGdpNotice([d], { ...skill, disableModelInvocation: true }, path, digest), false)
  assert.equal(pinnedGdpNotice([d], { ...skill, filePath: '/other/SKILL.md' }, path, digest), false)
})

test('plain Pi keeps its original digest, with no GDP installation or checks', () => {
  const plain = plan('', 'pi')
  assert.equal(plain.digest, '477e1e235ad0d16afc4ce3101dc300596d579127079506559060f2a46893aee5')
  assert.doesNotMatch(Object.values(scripts(plain.recipe)).join('\n'), /gdp-wired|typescript@|codeload/)
})

test('Fabric installs GDP-wired and TypeScript together and verifies a law before publishing', () => {
  const { install, verify } = scripts(plan('', 'fabric').recipe)
  assert.match(install, /npm install .*'gdp-wired@0\.75\.1' 'typescript@5\.9\.3'/)
  assert.match(install, /gdp-wired\/tar\.gz\/[0-9a-f]{40}'/)
  assert.match(verify, /gdp-wired" check "\$sample" --no-propose/)
  assert.ok(verify.includes('loader.getSkills()'))
  assert.doesNotMatch(verify, /curl|npm install/)
})

const fabric = { ...plan('', 'fabric').recipe, node: process.versions.node }
const { install, verify } = scripts(fabric)
const fragment = install.slice(install.indexOf('(\n  cd "$root"'), install.indexOf('\nfor entry in'))
const report = (exit, verdict, evidence) => JSON.stringify({
  exit, rules: [{ entry: 'bounded', ok: true, laws: [{ name: 'bounded', expr: 'result <= limit', verdict, ...evidence }] }],
})
const positive = report(0, 'proven', { scope: 'decision' })
const negative = report(1, 'broken', { run: ['bounded(value=1, limit=-1)'] })

// Run the generated skill installer (no npm) and full verifier in a disposable home.
// Use the pinned SDK directly. Fixture Pi discovery and the TS CLI (optional peer not installed).
function image(t) {
  const home = mkdtempSync(join(tmpdir(), 'piib-skill-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.local/share/pi-instabox'), modules = join(root, 'node_modules')
  const agent = join(home, '.pi/agent')
  const put = (file, body) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body, { mode: 0o700 })
  }
  const pkg = join(modules, '@earendil-works/pi-coding-agent')
  put(join(pkg, 'package.json'), '{"type":"module","exports":"./index.js"}')
  put(join(pkg, 'index.js'), `
    import { existsSync } from 'node:fs'
    export class DefaultResourceLoader {
      async reload() {
        if (process.env.MODE === 'error') throw Error('loader failed')
        if (process.env.MODE === 'exit3') process.exit(3)
      }
      getSkills() {
        const mode = process.env.MODE
        const baseDir = mode === 'fallback' ? process.env.PI_CODING_AGENT_DIR + '/skills/gdp-wired' : 'existing'
        const skill = { name: 'gdp-wired', baseDir, disableModelInvocation: mode === 'disabled' }
        const diagnostics = mode === 'collision' ? [{ collision: { name: 'gdp-wired' } }] : []
        if (mode === 'untrusted-warning') diagnostics.push({ type: 'warning',
          path: '/existing/gdp-wired/SKILL.md', message: 'description exceeds 1024 characters (1210)' })
        return { skills: mode === 'absent' || !existsSync(baseDir) ? [] : [skill], diagnostics }
      }
    }
  `)
  put(join(home, 'curl'), '#!/bin/sh\ntouch "$HOME/fetched"\ntest "$MODE" = fallback || exit 55\necho archive\n')
  put(join(home, 'tar'), '#!/bin/sh\nread archive && cp -R "$root/existing/." "$3/"\n')
  const write = (file, bytes) => put(join(root, 'existing', file), bytes)
  write('SKILL.md', 'present')
  const complete = () => gdpSkillFiles.forEach(file => write(file, 'content of ' + file + '\n'))
  symlinkSync(new URL('../node_modules/gdp-wired', import.meta.url), join(modules, 'gdp-wired'))
  put(join(modules, 'typescript/package.json'), '{"version":"5.9.3"}')
  put(join(modules, '.bin/gdp-wired'), `#!/bin/sh
    test "$1" = check && test -s "$2" && test "$3" = --no-propose && test "$4" = --json || exit 8
    if grep -q 'return value' "$2"; then echo "$NEGATIVE"; exit "$NEGATIVE_EXIT"; fi
    echo "$POSITIVE"
    exit "$POSITIVE_EXIT"
  `)
  put(join(home, '.local/bin/pi'), `#!/bin/sh
    if [ "$1" = list ]; then echo 'npm:pi-fabric@${fabric.fabric}'; else echo ${fabric.pi}; fi
  `)
  put(join(home, '.local/bin/pi-fabric'), `#!/bin/sh\necho ${fabric.fabric}\n`)
  symlinkSync(join(modules, '.bin/gdp-wired'), join(home, '.local/bin/gdp-wired'))
  put(join(agent, 'npm/node_modules/pi-fabric/package.json'), JSON.stringify({ version: fabric.fabric }))
  const run = (input, mode, env) => spawnSync('bash', ['-se'], {
    input: 'set -euo pipefail\n' + input + '\n', cwd: home, timeout: 15_000, encoding: 'utf8',
    env: {
      HOME: home, root, PI_CODING_AGENT_DIR: agent, MODE: mode, TMPDIR: home,
      PATH: home + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
      POSITIVE: positive, NEGATIVE: negative, POSITIVE_EXIT: '0', NEGATIVE_EXIT: '1', ...env,
    },
  })
  return { complete, write, fetched: () => existsSync(join(home, 'fetched')),
    install: mode => run(fragment, mode), verify: (mode, env, input = verify) => run(input, mode, env) }
}

function passed({ status, stdout, stderr }) {
  assert.equal(status, 0, stderr)
  return stdout
}

test('only absence permits a fetch, and an unsuccessful download stops the build', (t) => {
  const vm = image(t)
  assert.doesNotMatch(fragment, /npm install/)
  for (const mode of ['error', 'exit3', 'disabled', 'collision', 'untrusted-warning', 'incomplete']) {
    assert.notEqual(vm.install(mode).status, 0)
    assert.equal(vm.fetched(), false)
  }
  vm.complete()
  passed(vm.install('present'))
  assert.equal(vm.fetched(), false)
  assert.notEqual(vm.install('absent').status, 0)
  assert.equal(vm.fetched(), true)
})

test('a failing Fabric verifier emits a fixed stage and no success marker', t => {
  const vm = image(t)
  vm.complete()
  passed(vm.install('present'))
  const run = vm.verify('present', { POSITIVE_EXIT: '1' })
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /^PIIB_STEP_FAILED gdp-verify$/m)
  assert.doesNotMatch(run.stdout, /PIIB_GDP|PIIB_VERIFIED/)
})

test('verification proves the bound, replays the mutant and records actual skill bytes without assuming origin', (t) => {
  const vm = image(t)
  vm.complete()
  passed(vm.install('present'))
  const output = passed(vm.verify('present'))
  assert.equal(output, passed(vm.verify('present')))
  const result = parseGdpEvidence(output, fabric.gdpWired)
  assert.equal(result.positive, 'proven')
  assert.equal(result.broken, 'refuted')
  assert.equal(result.skill.source, 'unknown')
  assert.equal(Object.keys(result.skill.files).length, 11)
  for (const file of gdpSkillFiles) {
    assert.equal(result.skill.files[file], createHash('sha256').update('content of ' + file + '\n').digest('hex'))
  }
  vm.write('references/shipping.md', 'different')
  const changed = vm.verify('present')
  assert.notEqual(changed.status, 0)
  assert.match(changed.stderr, /skill changed/)
  assert.doesNotMatch(changed.stdout, /PIIB_GDP|PIIB_VERIFIED/)
})

test('only a successful pinned fallback records the commit, bound to the enabled copy', (t) => {
  const vm = image(t)
  vm.complete()
  passed(vm.install('fallback'))
  assert.equal(vm.fetched(), true)
  const result = parseGdpEvidence(passed(vm.verify('fallback')), fabric.gdpWired)
  assert.equal(result.skill.source, 'cf12bcd6fd2a68d0200040a2ab0567f8c2f69838')
  assert.notEqual(vm.verify('present').status, 0)
})

test('CLI failure, unchecked proof, unknown or unreplayable mutant block both success markers', (t) => {
  const vm = image(t)
  vm.complete()
  passed(vm.install('present'))
  const refused = ({status, stdout, stderr}, message) => {
    assert.notEqual(status, 0)
    assert.doesNotMatch(stdout, /PIIB_GDP|PIIB_VERIFIED/)
    if (message) assert.match(stderr, message)
  }
  refused(vm.verify('present', { POSITIVE_EXIT: '1' }))
  refused(vm.verify('present', { POSITIVE: positive.replace('proven', 'unknown') }), /control verdict/)
  for (const status of ['0', '2']) refused(vm.verify('present', { NEGATIVE_EXIT: status }))
  refused(vm.verify('present', { NEGATIVE: report(1, 'unknown') }), /control verdict/)
  refused(vm.verify('present', { NEGATIVE: report(1, 'broken') }), /control evidence/)
  for (const proof of ['{ proven: true, checked: false }', '{ proven: true, checked: true, assumes: {} }']) {
    refused(vm.verify('present', {}, verify.replace('prove(bounded)', proof)), /proof unchecked/)
  }
  for (const result of ['prove(bounded)', '{ proven: false, stuck: "unknown" }',
    '{ proven: false, stuck: "sat", witness: { value: 0, limit: 0 } }']) {
    refused(vm.verify('present', {}, verify.replace('prove(broken)', result)), /failed to refute/)
  }
})

test('evidence must be canonical, complete, unique and directly precede final verification', () => {
  const files = Object.fromEntries(gdpSkillFiles.map(file => [file, 'a'.repeat(64)]))
  const record = { gdpWired: '0.75.1', typescript: '5.9.3', positive: 'proven', broken: 'refuted', skill: { source: 'unknown', files } }
  const marker = 'PIIB_GDP ' + JSON.stringify(record)
  const good = marker + '\nPIIB_VERIFIED\n'
  const parse = output => parseGdpEvidence(output, '0.75.1')
  assert.deepEqual(parse(good), record)
  for (const output of ['PIIB_VERIFIED', marker, marker + '\n' + good, good + 'trailing',
    good.replace('0.75.1', '0.75.2'), good.replace('unknown', 'upstream'), good.replace('refuted', 'unknown'),
    good.replace('a'.repeat(64), 'abc'), good.replace('SKILL.md', 'wrong'), good.replace('{', '{"extra":1,'),
    good.replace('\n', '\nlog\n'), good.replace('{', '')]) {
    assert.throws(() => parse(output), /GDP-wired verification evidence/)
  }
})
