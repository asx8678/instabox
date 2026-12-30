import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import test from 'node:test'
import { launchContained, releaseContained, stopContained } from '../remote/containment.mjs'

const binding = () => ({ jobId: randomUUID(), epoch: randomUUID(), deadline: Date.now() + 60_000,
  runtime: '/opt/pi-instabox/runtime', work: '/var/lib/pi-instabox/job/work' })
const command = (args, name) => args.find(v => v.startsWith(name + '='))?.slice(name.length + 1)
function platform(t, value) {
  for (const [key, v] of Object.entries({ platform: value, arch: 'x64' })) {
    const descriptor = Object.getOwnPropertyDescriptor(process, key)
    Object.defineProperty(process, key, { value: v })
    t.after(() => Object.defineProperty(process, key, descriptor))
  }
}

test('Darwin is unavailable even with an override; no child or service requests', async t => {
  platform(t, 'darwin')
  const spawn = t.mock.method(cp, 'spawn', assert.fail), exec = t.mock.method(cp, 'execFile', assert.fail)
  const input = { ...binding(), allowUncontained: true, command: '/bin/sh' }
  await assert.rejects(launchContained(input), /Linux/)
  assert.equal(await stopContained(input), false)
  assert.equal(spawn.mock.callCount() + exec.mock.callCount(), 0)
})

// Simulate the system manager, procfs, the private inode receipt, and a v2
// hierarchy separately. No launch adapter or production test switch exists.
function machine(t) {
  platform(t, 'linux')
  const input = binding(), { jobId, epoch, work, runtime } = input
  const base = '/run/piib-' + jobId + '-' + epoch, root = base + '/root'
  const unit = base.slice(5) + '.service', group = '/system.slice/' + unit
  const slice = '/sys/fs/cgroup/system.slice', p = '/proc/71'
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
  const files = new Map([
    ['/proc/1/comm', 'systemd'], ['/proc/self/cgroup', '0::/system.slice/controller.service'],
    ['/etc/passwd', 'root:x:0:0::/root:/bin/sh'], ['/etc/group', 'root:x:0:'],
    [slice + '/cgroup.controllers', 'cpu memory pids'], [slice + '/' + unit + '/cgroup.procs', '71'],
    [p + '/cgroup', '0::' + group], [p + '/net/dev', 'header\nheader\n lo: 0 0'],
    [p + '/status', ['Uid', 'Gid'].map(k => k + ':\t57193\t57193\t57193\t57193').join('\n') +
      '\nCapInh: 0\nCapPrm: 0\nCapEff: 0\nCapBnd: 0\nCapAmb: 0\nNoNewPrivs: 1\nSeccomp: 2'],
    [p + '/mountinfo', '1 2 3 4 / ro\n1 2 3 4 /opt/piib ro,noexec\n1 2 3 4 /work rw,noexec'],
  ])
  const fake = { input, files, child, unit, p, base, group, root, stops: 0, launches: 0,
    info: {}, active: true, populated: '1', uid: 0, receipt: true }
  t.mock.method(process, 'getuid', () => fake.uid)
  t.mock.method(process, 'geteuid', () => fake.uid)
  const aliases = {
    [p + '/root']: root, [p + '/root/work']: work, [p + '/root/opt/piib']: runtime,
    [p + '/exe']: runtime + '/node_modules/.bin/node', [p + '/fd/3']: root + '/passed',
  }
  function stat(path) {
    if (path.endsWith('/admit') && !files.has(path)) return
    if (path.endsWith(unit) && fake.absent) return
    const file = /\/((?:test-)?runner.mjs|node|admit|session.json)$/.test(path)
    return { mode: path.endsWith('/node') ? 0o755 : file ? 0o644 : 0o700, dev: 9n, ino: aliases[path] ?? path,
      uid: 0, nlink: 1, isDirectory: () => !file, isFile: () => file && fake.link !== path,
      isSymbolicLink: () => fake.link === path }
  }
  const dirs = new Set()
  const ops = {
    statSync: stat, lstatSync: stat, realpathSync: v => v, statfsSync: () => ({ type: 0x63677270 }),
    readdirSync(path) {
      if (path === p + '/fd') return fake.receipt ? ['3'] : []
      return path === work ? ['session.json'] : []
    },
    readFileSync(path) {
      if (path === slice + '/' + unit + '/cgroup.events') return 'populated ' + fake.populated
      if (!files.has(path)) throw Error('Missing fake file ' + path)
      return files.get(path)
    },
    mkdirSync(path) {
      if (dirs.has(path)) throw Error('Already reserved')
      dirs.add(path)
    },
    rmdirSync(path) {
      if ([...dirs].some(d => d.startsWith(path + '/')) || !dirs.delete(path)) throw Error('Not an empty reservation')
    },
    chmodSync() {}, symlinkSync() {}, chownSync() {},
    writeFileSync: (path, text) => files.set(path, text), rmSync: path => files.delete(path),
    renameSync(from, to) {
      assert.ok(files.has(from))
      files.set(to, files.get(from))
      files.delete(from)
    },
  }
  for (const [k, fn] of Object.entries(ops)) t.mock.method(fs, k, fn)
  t.mock.method(cp, 'spawn', (file, args, options) => {
    assert.equal(file, '/usr/bin/systemd-run')
    fake.launches++
    fake.options = options
    fake.args = args
    return child
  })
  t.mock.method(cp, 'execFile', (file, args, options, done) => {
    assert.equal(file, '/usr/bin/systemctl')
    assert.ok(options.timeout)
    assert.ok(args.includes(unit))
    if (args.includes('stop')) {
      fake.stops++
      fake.active = false
      return done(null, '')
    }
    assert.ok(args.includes('show'))
    const info = fake.active ? {
      Id: unit, ActiveState: 'active', SubState: 'running', Transient: 'yes', LoadState: 'loaded',
      ControlGroup: group, Description: command(fake.args, '--description'), MainPID: '71',
      RuntimeMaxUSec: command(fake.args, '--property=RuntimeMaxSec'), ...fake.info,
    } : { Id: unit, ActiveState: 'inactive', LoadState: 'not-found', ControlGroup: '' }
    done(null, command(args, '--property').split(',').map(key => key + '=' +
      (info[key] ?? command(fake.args, '--property=' + key) ?? '')).join('\n'))
  })
  return fake
}

test('fixed command and clean env, admission only with live inode, cgroup and namespace evidence', async t => {
  const f = machine(t)
  const scope = await launchContained({ ...f.input, command: '/bin/sh', env: { NODE_OPTIONS: 'bad' } })
  assert.equal(f.child, scope.child)
  assert.equal(f.launches, 1)
  assert.equal(f.options.stdio, 'pipe')
  assert.deepEqual(f.options.env, { PATH: '/usr/bin:/bin', LC_ALL: 'C' })
  assert.equal(command(f.args, '--unit'), f.unit)
  for (const arg of ['--system', '--quiet', '--pipe', '--property=KillMode=control-group',
    '--property=User=57193', '--property=DynamicUser=yes', '--property=PrivateNetwork=yes', '--property=CapabilityBoundingSet=',
    '--property=ReadWritePaths=+/work', '--property=NoExecPaths=+/ +/work +/opt/piib', '--property=ProtectSystem=strict'])
    assert.ok(f.args.includes(arg))
  assert.ok(f.args.includes('TMPDIR=/work'))
  assert.ok(f.args.includes('--property=ReadOnlyPaths=+/run'))
  assert.ok(command(f.args, '--property=InaccessiblePaths').includes('-+/run/systemd/private -+/run/systemd/journal -+/run/dbus'))
  assert.ok(!command(f.args, '--property=InaccessiblePaths').split(' ').includes('+/run'))
  assert.match(command(f.args, '--property=InaccessiblePaths'), /\+\/tmp \+\/var\/tmp/)
  const mounts = command(f.args, '--property=BindReadOnlyPaths')
  assert.match(mounts, /runtime:\/opt\/piib:norbind/)
  assert.ok(mounts.includes('/runtime/node_modules/.bin/node:/opt/piib/node_modules/.bin/node:norbind'))
  const exec = command(f.args, '--property=ExecPaths').split(' ')
  assert.ok(exec.includes('+/lib/x86_64-linux-gnu/libc.so.6') && exec.includes('+/lib64/ld-linux-x86-64.so.2'))
  assert.ok(!exec.includes('+/lib') && !exec.includes('+/lib64'))
  assert.deepEqual(f.args.slice(-3), ['/opt/piib/node_modules/.bin/node', '--import=file:///gate.mjs', '/opt/piib/runner.mjs'])
  assert.doesNotMatch(f.args.join(' '), /NODE_OPTIONS|\/bin\/sh/)
  assert.ok(!f.files.has(f.root + '/admit'))
  await scope.ready()
  assert.ok(f.files.has(f.root + '/admit'))
  assert.equal(await scope.quiescent(), false)
  assert.equal(f.stops, 0)
  // systemctl exit success and unit disappearance are not terminal evidence.
  assert.equal(await stopContained(f.input), false)
  assert.equal(f.stops, 1)
  f.populated = '?'
  assert.equal(await scope.quiescent(), false)
  f.populated = '0'
  assert.equal(await scope.quiescent(), true)
  f.absent = true
  assert.equal(await scope.stop(), true)
  assert.equal(f.stops, 1)
})

function resourceLimits(f) {
  const group = '/sys/fs/cgroup' + f.group
  f.files.set(group + '/pids.max', '32')
  f.files.set(group + '/memory.max', '268435456')
  f.files.set(group + '/memory.swap.max', '0')
  f.files.set(f.p + '/limits', 'Max file size             1048576              1048576              bytes')
}

test('test service uses its fixed runner, attested limits and single-use UID handoff', async t => {
  const f = machine(t)
  resourceLimits(f)
  const service = await launchContained({ ...f.input, deadline: Date.now() + 70_000, testing: true })
  assert.equal(f.args.at(-1), '/opt/piib/test-runner.mjs')
  for (const flag of ['MemoryMax=256M', 'TasksMax=32', 'LimitFSIZE=1M', 'MemorySwapMax=0', 'RuntimeMaxSec=50s'])
    assert.ok(f.args.includes('--property=' + flag))
  assert.equal(await releaseContained(f.input), false)
  await service.ready()
  assert.equal(await releaseContained(f.input), false)
  f.populated = '0'
  assert.equal(await service.stop(), true)
  assert.equal(await releaseContained(f.input), true)
  assert.equal(await releaseContained(f.input), false)
  await assert.rejects(launchContained(f.input), /Already reserved/)
})

test('test resource drift blocks admission and subsequent UID release', async t => {
  const f = machine(t)
  resourceLimits(f)
  f.files.set('/sys/fs/cgroup' + f.group + '/memory.max', 'max')
  const service = await launchContained({ ...f.input, testing: true })
  await assert.rejects(service.ready(), /resource limits/)
  assert.equal(f.files.has(f.root + '/admit'), false)
  assert.equal(await releaseContained(f.input), false)
})

test('independent guard can stop before admission and permanently revoke a racing release', async t => {
  const f = machine(t)
  const scope = await launchContained(f.input)
  f.populated = '0'
  assert.equal(await stopContained(f.input), true)
  assert.equal(await scope.quiescent(), true)
  assert.equal(f.stops, 1)
  assert.ok(!f.files.has(f.base + '/permit') && !f.files.has(f.root + '/admit'))
})

test('wrong uid, invalid job, short deadline, unsafe inputs refuse before spawn', async t => {
  const f = machine(t)
  f.uid = 1000
  await assert.rejects(launchContained(f.input), /root/)
  f.uid = 0
  for (const patch of [{ jobId: '../other' }, { epoch: ['bad'] }, { deadline: Date.now() + 500 },
    { work: '/work:/run' }, { runtime: '/opt/%i' }, { runtime: f.input.work }])
    await assert.rejects(launchContained({ ...f.input, ...patch }))
  f.link = f.input.work + '/session.json'
  await assert.rejects(launchContained(f.input))
  assert.equal(f.launches, 0)
})

for (const [label, mutate] of Object.entries({
  'unconfirmed transient identity': f => { f.info.DynamicUser = 'no' },
  'weak kill mode': f => { f.info.KillMode = 'process' },
  'unbounded runtime': f => { f.info.RuntimeMaxUSec = 'infinity' },
  'network disabled only on paper': f => f.files.set(f.p + '/net/dev', '1\n2\nlo: 0\neth0: 0'),
  'writable package': f => f.files.set(f.p + '/mountinfo', f.files.get(f.p + '/mountinfo').replace('piib ro', 'piib rw')),
  'unexpected writable mount': f => f.files.set(f.p + '/mountinfo', f.files.get(f.p + '/mountinfo') + '\n1 2 3 4 /run rw'),
  'wrong cgroup': f => f.files.set(f.p + '/cgroup', '0::/other'),
  'ambient capabilities': f => f.files.set(f.p + '/status', f.files.get(f.p + '/status').replace('CapAmb: 0', 'CapAmb: 1')),
  'missing canary': f => { f.receipt = false; setImmediate(() => { f.child.exitCode = 1 }) },
})) test('rejects ' + label + ' before admission', async t => {
  const f = machine(t)
  const scope = await launchContained(f.input)
  mutate(f)
  await assert.rejects(scope.ready(), /Containment unavailable/)
  assert.ok(!f.files.has(f.root + '/admit'))
  assert.equal(f.stops, 1)
})

test('guard refuses a stale epoch, changed binding, or not-yet-observed service', async t => {
  const f = machine(t)
  const scope = await launchContained(f.input)
  assert.equal(await stopContained({ ...f.input, epoch: randomUUID() }), false)
  for (const info of [{ Description: randomUUID() }, { Transient: 'no' }, { ControlGroup: '/other' },
    { Id: 'some-other.service' }, { RootDirectory: '/' }]) {
    f.info = info
    assert.equal(await scope.stop(), false)
  }
  f.active = false
  f.absent = true
  assert.equal(await scope.stop(), false)
  assert.equal(f.stops, 0)
})

// Opt in only on a fresh, explicitly disposable systemd VM with the standalone
// Node Linux x64 binary. No sudo, deployment or package installation in tests.
test('Linux systemd: controller death leaves the detached descendant bound for guard shutdown', {
  skip: process.env.PIIB_TEST_SYSTEMD !== 'disposable-worker',
  timeout: 45_000,
}, async t => {
  assert.ok(process.platform === 'linux' && process.arch === 'x64' && process.getuid() === 0 &&
    fs.existsSync('/run/systemd/system') && fs.existsSync('/sys/fs/cgroup/cgroup.controllers'),
    'The requested orphan trial requires a disposable x86-64 Linux systemd/cgroup-v2 VM as root.')
  const dir = fs.mkdtempSync('/var/lib/piib-test-')
  const input = { ...binding(), work: dir + '/work', runtime: dir + '/runtime' }
  const group = '/system.slice/piib-' + input.jobId + '-' + input.epoch + '.service'
  const file = '/sys/fs/cgroup' + group + '/cgroup.events'
  t.after(async () => {
    if (await stopContained(input)) fs.rmSync(dir, { recursive: true, force: true })
  })
  for (const suffix of ['/work', '/runtime', '/runtime/node_modules', '/runtime/node_modules/.bin']) {
    fs.mkdirSync(dir + suffix)
    fs.chmodSync(dir + suffix, 0o755)
  }
  const node = input.runtime + '/node_modules/.bin/node'
  fs.copyFileSync(process.execPath, node)
  fs.chmodSync(node, 0o755)
  fs.writeFileSync(input.runtime + '/runner.mjs', `
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore', detached: true })
    await once(child, 'spawn')
    console.log(JSON.stringify([process.pid, child.pid]))
    setTimeout(() => {}, 60000)
  `)
  fs.chmodSync(input.runtime + '/runner.mjs', 0o644)
  const controller = cp.spawn(process.execPath, ['--input-type=module', '-e', `
    import { once } from 'node:events'
    import { createInterface } from 'node:readline'
    import { launchContained } from ${JSON.stringify(import.meta.resolve('../remote/containment.mjs'))}
    const scope = await launchContained(JSON.parse(process.argv[1]))
    scope.child.stderr.pipe(process.stderr)
    const line = once(createInterface({ input: scope.child.stdout }), 'line')
    await scope.ready()
    process.send(JSON.parse((await line)[0]))
  `, JSON.stringify(input)], { env: {}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(controller, 'exit')
  t.after(() => { if (controller.exitCode === null && controller.signalCode === null) controller.kill('SIGKILL') })
  const [pids] = await Promise.race([once(controller, 'message'), exited.then(() => [null])])
  assert.equal(pids?.length, 2)
  assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 1) && pids[0] !== pids[1])
  const stat = pid => {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
    return { state: fields[0], parent: Number(fields[1]), session: Number(fields[3]), start: fields[19] }
  }
  const [main, detached] = pids.map(stat)
  assert.equal(detached.parent, pids[0])
  assert.equal(detached.session, pids[1])
  assert.notEqual(main.session, detached.session)
  controller.kill('SIGKILL')
  assert.deepEqual(await exited, [null, 'SIGKILL'])
  for (const pid of pids) {
    assert.equal(fs.readFileSync('/proc/' + pid + '/cgroup', 'utf8').trim(), '0::' + group)
    assert.equal(fs.statSync('/proc/' + pid).uid, 57193)
    assert.doesNotMatch(stat(pid).state, /^[ZX]$/)
  }
  assert.match(fs.readFileSync(file, 'utf8'), /^populated 1$/m)
  t.diagnostic(`After controller SIGKILL: two live processes in distinct sessions, UID 57193, ${group} populated=1`)
  assert.equal(await stopContained(input), true)
  assert.equal(await stopContained(input), true)
  if (fs.existsSync(file)) assert.match(fs.readFileSync(file, 'utf8'), /^populated 0$/m)
  for (const [i, pid] of pids.entries()) {
    try {
      const current = stat(pid)
      if (current.start === [main, detached][i].start) assert.match(current.state, /^[ZX]$/)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  t.diagnostic('After independent stop: no surviving workload processes; cgroup empty or gone; repeated stop confirmed')
})
