// Sent verbatim by clone-probe.js, never loaded from a workspace or profile.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

function check(ok) {
  if (!ok) throw Error('Clone check failed.')
}

const piName = '@earendil-works/pi-coding-agent'
const bin = 'node_modules/.bin'
const runtime = '.local/share/pi-instabox'
const plugins = '.pi/agent/npm'
const extension = 'node_modules/pi-fabric/dist/extension-bootstrap.js'

function file(path, limit = 512 * 1024) {
  const info = lstatSync(path)
  check(info.isFile() && info.size > 0 && info.size <= limit && realpathSync(path) === path)
  return readFileSync(path)
}

function modules(root) {
  const paths = []
  let count = 0
  function walk(path, scoped = false) {
    const dir = join(root, path), stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return
    check(stat.isDirectory() && path.length <= 1024 && !stat.isSymbolicLink())
    const entries = opendirSync(dir)
    try {
      for (let item; (item = entries.readSync());) {
        check(++count <= 8192)
        if (item.name === '.bin' || item.name === '.package-lock.json') continue
        check(item.isDirectory() && !item.name.startsWith('.'))
        const rel = join(path, item.name)
        if (!scoped && item.name.startsWith('@')) walk(rel, true)
        else {
          paths.push(rel)
          walk(join(rel, 'node_modules'))
        }
      }
    } finally { entries.closeSync() }
  }
  walk('node_modules')
  return paths.sort()
}

// The public lock can include optional packages for other platforms. Compare
// the hidden npm lock with the resolved lock and real package manifests;
// never send paths, URLs or manifest bytes back to the management client.
export function inventory(home, spec) {
  const hash = createHash('sha256')
  let remaining = 64 << 20
  function tree(dir, expected) {
    function json(path, limit) {
      const bytes = file(join(home, dir, path), limit)
      remaining -= bytes.length
      check(remaining >= 0)
      hash.update(JSON.stringify([dir, path, bytes.length])).update(bytes)
      return JSON.parse(bytes)
    }
    const lock = json('package-lock.json', 8 << 20)
    const installed = json('node_modules/.package-lock.json', 8 << 20)
    check(lock.lockfileVersion === 3 && installed.lockfileVersion === 3)
    const packages = modules(join(home, dir))
    check(packages.length === Object.keys(installed.packages).length)
    for (const [name, version] of Object.entries(expected)) {
      const path = 'node_modules/' + name
      check(installed.packages[path]?.version === version && (installed.packages[path].name ?? name) === name)
    }
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path && entry.optional !== true) check(Object.hasOwn(installed.packages, path))
    }
    for (const path of packages) {
      const entry = installed.packages[path], resolved = lock.packages[path]
      check(!entry.link && typeof entry.version === 'string' && entry.version === resolved.version &&
        entry.integrity === resolved.integrity && entry.name === resolved.name)
      const pkg = json(path + '/package.json')
      check(pkg.name === (entry.name ?? path.split('node_modules/').at(-1)) && pkg.version === entry.version)
    }
  }
  tree(runtime, { 'node-linux-x64': spec.node, [piName]: spec.pi, 'gdp-wired': spec.gdpWired, typescript: '5.9.3' })
  tree(plugins, { 'pi-fabric': spec.fabric })
  return hash.digest('hex')
}

export async function checkResources(home, spec, knownNotice = () => false) {
  const root = join(home, runtime), npm = join(home, plugins), agentDir = dirname(npm)
  const pi = join(root, 'node_modules', piName)
  const prefix = [join(root, bin), join(npm, bin), join(home, '.local/bin')].join(':')
  check(process.env.PATH === prefix + ':/usr/bin:/bin' && process.env.PI_CODING_AGENT_DIR === agentDir &&
    process.env.PI_OFFLINE === '1' && process.env.npm_config_offline === 'true')
  check(file(join(home, '.profile')).toString().endsWith(
    'export PATH="$HOME/.local/share/pi-instabox/node_modules/.bin:$HOME/.pi/agent/npm/node_modules/.bin:$HOME/.local/bin:$PATH"\n'))
  check(realpathSync(join(root, bin, 'node')) === process.execPath &&
    realpathSync(join(root, bin, 'pi')) === join(pi, 'dist/bundle/cli.js') &&
    realpathSync(join(root, bin, 'gdp-wired')) === join(root, 'node_modules/gdp-wired/dist/core/cli.js') &&
    realpathSync(join(npm, bin, 'pi-fabric')) === join(npm, 'node_modules/pi-fabric/dist/cli/pi-fabric') &&
    realpathSync(join(pi, 'dist/index.js')) === join(pi, 'dist/index.js') &&
    realpathSync(join(npm, extension)) === join(npm, extension))
  const saved = JSON.parse(file(join(agentDir, 'settings.json')))
  check(JSON.stringify(saved.packages) === JSON.stringify(['npm:pi-fabric@' + spec.fabric]))
  const { DefaultResourceLoader, DefaultPackageManager, SettingsManager } =
    await import(pathToFileURL(join(pi, 'dist/index.js')))
  const options = { cwd: home, agentDir, settingsManager: SettingsManager.create(home, agentDir) }
  const resolved = await new DefaultPackageManager(options).resolve()
  const enabled = resolved.extensions.filter(item => item.enabled)
  check(resolved.installFailures.length === 0 && enabled.length === 1 && enabled[0].path === join(npm, extension))
  // Do not execute auto-discovered extensions in the saved home.
  const loader = new DefaultResourceLoader({ ...options, noExtensions: true, noContextFiles: true })
  await loader.reload()
  const { skills, diagnostics } = loader.getSkills()
  const gdp = skills.filter(s => s.name === 'gdp-wired')
  check(gdp.length === 1 && !gdp[0].disableModelInvocation && !loader.getExtensions().errors.length)
  if (diagnostics.length) {
    const entry = join(agentDir, 'skills/gdp-wired/SKILL.md')
    check(knownNotice(diagnostics, gdp[0], entry, createHash('sha256').update(file(entry)).digest('hex')))
  }
}

// The denial reason is issued only after a registered hook AND a successful
// model-free host reply. Even a broken hook would only allow a read-only list.
const bridge = `export default function (pi) {
  const FABRIC_PROGRAM_RUN_EVENT = 'pi-fabric:program:run:v1'
  let registered = false, host = false
  pi.on('session_start', () => {
    pi.events.emit('pi-fabric:action-policy:register:v1', {
      version: 1, name: 'piib-probe', respond: r => { registered = r.ok === true },
      hook: ({action, args, context}) => {
        if (context.parentToolCallId === 'call_probe') {
          const ok = registered && host && action.ref === 'agents.list' && args.scope === 'local'
          return { decision: 'deny', reason: ok ? 'clone-control' : 'invalid-control' }
        }
      },
    })
  })
  pi.on('before_agent_start', async (_event, ctx) => {
    if (!registered || ctx.model?.provider !== 'fixture' || ctx.model.id !== 'mock') return
    const reply = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 10000)
      pi.events.emit(FABRIC_PROGRAM_RUN_EVENT, {
        code: 'return (await agents.list({scope:"local"})).length',
        reply: result => { clearTimeout(timer); resolve(result) },
      })
    })
    host = reply?.ok === true && reply.value === 0
  })
}`

const call = {
  index: 0, id: 'call_probe', type: 'function',
  function: { name: 'fabric_exec', arguments: JSON.stringify({
    code: 'try { await agents.list({scope:"local"}) } catch (e) { return String(e) } return "admitted"',
  }) },
}
const denied = 'Error: agents.list is denied by the Fabric action policy hook piib-probe: clone-control'

export async function exerciseFabric(image) {
  const home = mkdtempSync('/tmp/piib-probe-'), agent = join(home, 'agent')
  let requests = 0, confirmed = false
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    const turn = ++requests
    try {
      check(turn <= 2 && req.method === 'POST' && req.url === '/v1/chat/completions')
      const chunks = []
      let length = 0
      for await (const chunk of req) {
        length += chunk.length
        check(length <= (2 << 20))
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks))
      check(body.model === 'mock' && body.stream === true && body.tools.length === 1 &&
        body.tools[0].function.name === 'fabric_exec')
      const tools = body.messages.filter(m => m.role === 'tool')
      check(tools.length === turn - 1)
      if (turn === 2) {
        check(tools[0].tool_call_id === call.id && tools[0].content === denied)
        confirmed = true
      }
      const delta = turn === 1 ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: 'done' }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: turn === 1 ? 'tool_calls' : 'stop' }]) {
        res.write('data: ' + JSON.stringify({ id: 'local', object: 'chat.completion.chunk', model: 'mock',
          choices: [{ index: 0, ...choice }] }) + '\n\n')
      }
      res.end('data: [DONE]\n\n')
    } catch { res.writeHead(400).end() }
  })
  server.maxConnections = 4
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    mkdirSync(agent, { mode: 0o700 })
    const write = (name, data) => writeFileSync(join(agent, name), data, { flag: 'wx', mode: 0o600 })
    write('bridge.mjs', bridge)
    write('models.json', JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions',
      apiKey: 'dummy', models: [{ id: 'mock' }],
    } } }))
    write('fabric.json', JSON.stringify({
      agents: { runner: 'pi-durable', transport: 'process', sharedDaemon: { mode: 'off' },
        recursive: false, maxConcurrent: 2, maxDepth: 1, childQuestions: 'route' },
      approvals: { policyHooks: true }, mesh: { enabled: true },
    }))
    const env = { HOME: home, TMPDIR: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      PI_CODING_AGENT_DIR: agent, PI_FABRIC_MESH_ROOT: join(home, 'mesh'), PI_OFFLINE: '1' }
    const run = promisify(execFile)(process.execPath, [
      join(image, runtime, bin, 'pi'), '--offline', '--no-approve', '--no-session', '--no-extensions',
      '--no-builtin-tools', '--no-skills', '--no-themes', '--no-prompt-templates', '--no-mcp', '--no-context-files',
      '--model', 'fixture/mock', '-e', join(image, plugins, extension), '-e', join(agent, 'bridge.mjs'),
      '-p', 'Run the local clone control.',
    ], { cwd: home, env, timeout: 45000, killSignal: 'SIGKILL', maxBuffer: 64 << 10 })
    run.child.stdin.end()
    const { stdout } = await run
    check(confirmed && requests === 2 && stdout.trim() === 'done')
  } finally {
    server.close()
    server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  }
}

async function runProbe(challenge, knownNotice) {
  const { spec } = challenge, home = process.env.HOME
  check(process.platform === 'linux' && process.arch === 'x64' && process.versions.node === spec.node)
  const inventoryDigest = inventory(home, spec)
  await checkResources(home, spec, knownNotice)
  await exerciseFabric(home)
  writeFileSync(3, 'PIIB_CLONE ' + JSON.stringify({
    ...challenge, platform: 'linux-x64', typescript: '5.9.3', profile: true,
    resources: true, host: true, fabricExec: true, policy: 'denied', inventoryDigest,
  }) + '\n')
}
