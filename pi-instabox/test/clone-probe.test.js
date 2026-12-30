import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { cloneProbeScript, parseCloneProbe, probeRecord } from '../clone-probe.js'
import { exerciseFabric, inventory } from '../remote/clone-probe.mjs'

const spec = { ...JSON.parse(readFileSync(new URL('../recipes/fabric.json', import.meta.url))), base: 'agent-browser@5' }
const nonce = 'abcd'.repeat(8), hash = '1'.repeat(64)
const line = probeRecord(spec, nonce, hash)

test('canonical one-line evidence binds every check, exact resolved spec and fresh nonce', () => {
  assert.equal(line.match(/\n/g)?.length, 1)
  assert.equal(parseCloneProbe(line, spec, nonce).inventoryDigest, hash)
  const full = nonce.repeat(2), sized = { ...spec, size: '4x8' }
  assert.deepEqual(parseCloneProbe(probeRecord(sized, full, hash), sized, full).spec, sized)
  for (const other of [sized, { ...spec, base: 'agent-browser@6' }])
    assert.throws(() => parseCloneProbe(line, other, nonce))
  assert.throws(() => parseCloneProbe(line, spec, full))
  for (const bad of [null, {}, '', 'x'.repeat(2000), line.trim(), line + '\n', line + line, 'noise\n' + line,
    line.replace('{', '{"host":true,'), line.replace('true', 'false'), line.replace('denied', 'allowed'),
    line.replace(hash, hash.slice(1)), line.replace('"policy"', '"arbitrary"'), line.replace('\n', '\r\n')])
    assert.throws(() => parseCloneProbe(bad, spec, nonce), /clone probe/)
})

test('pins and nonce are closed to arbitrary input; generated bash and stdin ESM parse offline', () => {
  for (const changes of [{ base: 'agent-browser' }, { base: 'agent-browser@1\nexit' }, { fabric: '0.154.5' },
    { node: '24.24.1' }, { pi: 'latest' }, { gdpWired: null }, { packages: ['other@1.0.0'] },
    { size: '$(exit)' }, { code: 'return 1' }]) {
    const invalid = { ...spec, ...changes }
    assert.throws(() => cloneProbeScript(invalid, nonce))
    assert.throws(() => parseCloneProbe(line, invalid, nonce))
  }
  for (const bad of [undefined, [nonce], nonce.slice(1), nonce.toUpperCase(), nonce + '\n', nonce.repeat(3)])
    assert.throws(() => cloneProbeScript(spec, bad))
  const script = cloneProbeScript(spec, nonce)
  assert.ok(script.length < 32 * 1024)
  assert.match(script, /env -i .*PI_OFFLINE=1/)
  assert.match(script, /timeout -s KILL 90s/)
  assert.ok(script.includes('export function pinnedGdpNotice('))
  assert.ok(script.includes('await runProbe(JSON.parse(process.argv[2]), pinnedGdpNotice)'))
  assert.doesNotMatch(script, /\bsudo\b|npm install|source .*profile|https:\/\//)
  assert.equal(script.replace(/^\{"version":.*$/m, ''),
    cloneProbeScript({ ...spec, size: '8x16' }, nonce.repeat(2)).replace(/^\{"version":.*$/m, ''))
  const source = script.split("<<'PIIB_CLONE_NODE'\n")[1].split('\nPIIB_CLONE_NODE')[0]
  const run = (bin, args, input) => spawnSync(bin, args, { input, env: { PATH: '/usr/bin:/bin' }, timeout: 5000 })
  assert.equal(run('/bin/bash', ['-n'], script).status, 0)
  assert.equal(run(process.execPath, ['--input-type=module', '--check'], source).status, 0)
})

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'piib-image-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.local/share/pi-instabox'), npm = join(home, '.pi/agent/npm')
  function write(path, data) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
  }
  function install(dir, versions) {
    const packages = {}
    for (const [name, version] of Object.entries(versions)) {
      const key = 'node_modules/' + name
      write(join(dir, key, 'package.json'), { name, version })
      packages[key] = { version, integrity: 'lock-test' }
    }
    write(join(dir, 'package-lock.json'), { lockfileVersion: 3, packages: {
      ...packages, 'node_modules/other-platform': { version: '2.0.0', optional: true },
    } })
    write(join(dir, 'node_modules/.package-lock.json'), { lockfileVersion: 3, packages })
  }
  install(root, { 'node-linux-x64': spec.node, '@earendil-works/pi-coding-agent': spec.pi,
    'gdp-wired': spec.gdpWired, typescript: '5.9.3', transitive: '1.0.0' })
  install(npm, { 'pi-fabric': spec.fabric })
  return { home, root, npm, write }
}

test('inventory covers both locks and actual installed packages; reject drift and unsafe paths', t => {
  const { home, root, npm, write } = fixture(t)
  const digest = () => inventory(home, spec), before = digest()
  assert.match(before, /^[a-f0-9]{64}$/)
  assert.equal(before, digest())
  const manifest = join(root, 'node_modules/transitive/package.json')
  write(manifest, { name: 'transitive', version: '1.0.0', extra: 'manifest change' })
  const changed = digest()
  assert.notEqual(before, changed)
  const lock = join(npm, 'package-lock.json')
  write(lock, readFileSync(lock, 'utf8') + '\n')
  assert.notEqual(changed, digest())
  const stray = join(root, 'node_modules/untracked')
  write(join(stray, 'package.json'), {})
  assert.throws(digest)
  rmSync(stray, { recursive: true })
  assert.throws(() => inventory(home, { ...spec, pi: '1.12.1' }))
  write(manifest, { name: 'transitive', version: '1.0.1' })
  assert.throws(digest)
  rmSync(manifest)
  write(join(home, 'outside'), { name: 'transitive', version: '1.0.0' })
  symlinkSync(join(home, 'outside'), manifest)
  assert.throws(digest)
})

test('profile must expose pinned bins and the enabled Fabric extension and GDP skill', t => {
  const { home, root, npm, write } = fixture(t), agent = dirname(npm)
  const pi = '@earendil-works/pi-coding-agent'
  for (const [dir, name, target] of [[root, 'pi', pi + '/dist/bundle/cli.js'],
    [root, 'gdp-wired', 'gdp-wired/dist/core/cli.js'], [npm, 'pi-fabric', 'pi-fabric/dist/cli/pi-fabric']]) {
    const path = join(dir, 'node_modules', target), bin = join(dir, 'node_modules/.bin')
    write(path, 'fixture')
    mkdirSync(bin, { recursive: true })
    symlinkSync(path, join(bin, name))
  }
  symlinkSync(process.execPath, join(root, 'node_modules/.bin/node'))
  const extension = join(npm, 'node_modules/pi-fabric/dist/extension-bootstrap.js')
  write(extension, 'throw Error("do not load during discovery")')
  write(join(agent, 'settings.json'), { packages: ['npm:pi-fabric@' + spec.fabric] })
  write(join(home, '.profile'), 'export PATH="$HOME/.local/share/pi-instabox/node_modules/.bin:$HOME/.pi/agent/npm/node_modules/.bin:$HOME/.local/bin:$PATH"\n')
  const sdk = join(root, 'node_modules', pi, 'dist/index.js')
  write(join(root, 'node_modules', pi, 'package.json'), { name: pi, version: spec.pi, type: 'module' })
  const loader = `export const SettingsManager = { create() {} }
    export class DefaultPackageManager { resolve() { return { installFailures: [],
      extensions: [{ enabled: true, path: ${JSON.stringify(extension)} }] } } }
    export class DefaultResourceLoader {
      constructor(options) { if (!options.noExtensions) throw Error() }
      reload() {}
      getSkills() { return { skills: [{ name: 'gdp-wired', disableModelInvocation: false }], diagnostics: [] } }
      getExtensions() { return { errors: [] } }
    }`
  const env = { HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', npm_config_offline: 'true',
    PATH: `${root}/node_modules/.bin:${npm}/node_modules/.bin:${home}/.local/bin:/usr/bin:/bin` }
  const probe = new URL('../remote/clone-probe.mjs', import.meta.url).href
  function run(source) {
    write(sdk, source)
    return spawnSync(process.execPath, ['--input-type=module'], { cwd: home, env, timeout: 5000,
      input: `import { checkResources } from ${JSON.stringify(probe)}; await checkResources(process.env.HOME, ${JSON.stringify(spec)})`,
    }).status
  }
  assert.equal(run(loader), 0)
  assert.notEqual(run(loader.replace('enabled: true', 'enabled: false')), 0)
  assert.notEqual(run(loader.replace('disableModelInvocation: false', 'disableModelInvocation: true')), 0)
  write(join(home, '.profile'), 'exit 0')
  assert.notEqual(run(loader), 0)
})

// Stand in only for Pi/Fabric. Exercise the real private loopback server, its
// scripted request, and the fixed bridge without executing a model response.
const fakePi = `import assert from 'node:assert/strict'
import fs from 'node:fs'
const agent = process.env.PI_CODING_AGENT_DIR
const provider = JSON.parse(fs.readFileSync(agent + '/models.json')).providers.fixture
assert.match(provider.baseUrl, /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/v1$/)
assert.equal(provider.apiKey, 'dummy')
assert.equal(process.env.PI_OFFLINE, '1')
const handlers = {}
let hook
const pi = {
  on: (key, cb) => { handlers[key] = cb },
  events: { emit: (event, e) => {
    if (event === 'pi-fabric:action-policy:register:v1') { hook = e.hook; e.respond({ ok: true }) }
    if (event === 'pi-fabric:program:run:v1') { assert.match(e.code, /agents.list/); e.reply({ ok: true, value: 0 }) }
  } },
}
async function send(messages) {
  const res = await fetch(provider.baseUrl + '/chat/completions', { method: 'POST', body: JSON.stringify({
    messages, model: 'mock', stream: true, tools: [{ function: { name: 'fabric_exec' } }],
  }) })
  assert.equal(res.status, 200)
  return JSON.parse((await res.text()).split('\\n')[0].slice(6)).choices[0].delta
}
async function run() {
  const bridge = await import(agent + '/bridge.mjs')
  bridge.default(pi)
  await handlers.session_start()
  await handlers.before_agent_start({}, { model: { provider: 'fixture', id: 'mock' } })
  const [call] = (await send([])).tool_calls
  assert.equal(call.function.name, 'fabric_exec')
  assert.match(JSON.parse(call.function.arguments).code, /agents.list/)
  const ref = 'agents.list'
  const reply = hook({ action: { ref }, args: { scope: 'local' }, context: { parentToolCallId: call.id } })
  assert.equal(reply.decision, 'deny')
  const content = 'Error: agents.list is denied by the Fabric action policy hook piib-probe: ' + reply.reason
  console.log((await send([{ role: 'tool', tool_call_id: call.id, content }])).content)
}
run().catch(() => { process.exitCode = 1 })`

test('loopback gate requires real host disposition, matching denied action and second turn', async t => {
  const { home, write, root } = fixture(t), pi = join(root, 'node_modules/.bin/pi')
  write(join(dirname(pi), 'package.json'), { type: 'module' })
  write(pi, fakePi)
  await exerciseFabric(home)
  for (const broken of [fakePi.replace('value: 0', 'value: 1'), fakePi.replace("scope: 'local'", "scope: 'other'"),
    `console.log('done')`]) {
    write(pi, broken)
    await assert.rejects(exerciseFabric(home))
  }
})
