// One disposable x86-64 Linux worker, unified hierarchy, system PID 1, root
// controller + independent root guard. No user manager or process-group path.
import cp from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const uid = 57193 // reserved, with no login, groups or other processes
const reservation = '/run/piib-worker-' + uid
const claim = (id, token) => reservation + '/' + id.unit + '-' + token
const node = '/opt/piib/node_modules/.bin/node'
const slice = '/sys/fs/cgroup/system.slice'
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const read = path => fs.readFileSync(path, 'utf8').trim()
const options = { cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }
const startup = 10_000
function requireThat(ok, reason) {
  if (!ok) throw Error('Containment unavailable: ' + reason + '.')
}

function identity({ jobId, epoch }) {
  requireThat(process.platform === 'linux' && process.arch === 'x64' &&
    process.getuid() === 0 && process.geteuid() === 0, 'Linux x86-64 root required')
  requireThat([jobId, epoch].every(x => typeof x === 'string' && uuid.test(x)), 'invalid attempt')
  requireThat(read('/proc/1/comm') === 'systemd' && /^0::\/[^\n]*$/.test(read('/proc/self/cgroup')) &&
    fs.statfsSync(slice).type === 0x63677270 && read(slice + '/cgroup.controllers'), 'systemd and cgroup v2 required')
  const name = 'piib-' + jobId + '-' + epoch
  const base = '/run/' + name, unit = name + '.service'
  return { base, root: base + '/root', unit, group: '/system.slice/' + unit }
}

// No writable or link ancestors, systemd specifiers, separators or escapes.
function trustedDir(path) {
  requireThat(typeof path === 'string' && /^(?:\/[a-zA-Z0-9_.-]+)+$/.test(path) &&
    fs.realpathSync(path) === path, 'unsafe directory')
  for (let p = path; p !== '/'; p = dirname(p)) {
    const s = fs.lstatSync(p)
    requireThat(s.isDirectory() && !s.uid && !(s.mode & 0o022), 'unsafe ancestor')
  }
}

function prepare({ runtime, work, runner }, id) {
  const { base, root } = id
  for (const dir of [runtime, work, '/run']) trustedDir(dir)
  requireThat(![runtime, work].some(p => base.startsWith(p + '/')) &&
    !(runtime + '/').startsWith(work + '/') && !(work + '/').startsWith(runtime + '/') &&
    !(fs.statSync(dirname(work)).mode & 0o077), 'private disjoint trees required')
  requireThat(!read('/etc/passwd').split('\n').some(row => row.split(':').slice(2, 4).includes(String(uid))) &&
    !read('/etc/group').split('\n').some(row => row.split(':')[2] === String(uid)), 'reserved uid/gid in use')
  // Never reuse an attempt, even after yielding the numeric uid.
  fs.mkdirSync(base, { mode: 0o700 })
  const token = randomUUID()
  const files = []
  function visit(path, input) {
    const s = fs.lstatSync(path)
    requireThat(!s.uid, 'non-root staging owner')
    if (!input && s.isSymbolicLink()) {
      requireThat(!fs.readlinkSync(path).startsWith('/') && fs.realpathSync(path).startsWith(runtime + '/'), 'runtime link')
      return
    }
    requireThat(!(s.mode & 0o7022) && (s.isDirectory() || (s.isFile() && s.nlink === 1)), 'unsafe staging entry')
    if (s.isDirectory()) for (const name of fs.readdirSync(path)) visit(join(path, name), input)
    if (input) files.push([path, s.isDirectory() || (s.mode & 0o100) ? 0o700 : 0o600])
  }
  visit(runtime, false)
  visit(work, true)
  const binary = fs.realpathSync(runtime + '/node_modules/.bin/node')
  requireThat(binary.startsWith(runtime + '/') && /^[a-zA-Z0-9_./-]+$/.test(binary) &&
    fs.statSync(binary).isFile() && (fs.statSync(binary).mode & 1) &&
    fs.lstatSync(runtime + '/' + runner).isFile(), 'missing runtime')

  // Only the empty root and these explicit mounts are visible inside the service.
  fs.writeFileSync(base + '/permit', '', { flag: 'wx' })
  // Once the guard can see the owner it can permanently revoke admission.
  fs.writeFileSync(base + '/owner', token, { flag: 'wx', mode: 0o600 })
  for (const dir of ['', '/dev', '/proc', '/sys', '/run', '/etc', '/work', '/opt', '/opt/piib',
    '/lib', '/lib/x86_64-linux-gnu', '/lib64', '/usr', '/usr/bin', '/tmp', '/var', '/var/tmp']) {
    fs.mkdirSync(root + dir)
    fs.chmodSync(root + dir, 0o755)
  }
  // DynamicUser implies PrivateTmp. A /tmp -> /work symlink makes systemd
  // replace the actual bind mount with its own private tmpfs. Mask both
  // conventional paths explicitly and use the sole writable tree as TMPDIR.
  for (const [path, text] of Object.entries({
    '/gate.mjs': gate, '/passed': '', '/etc/passwd': 'piib:x:' + uid + ':' + uid + '::/work/home:/nonexistent\n',
    '/etc/group': 'piib:x:' + uid + ':\n',
  })) {
    fs.writeFileSync(root + path, text, { flag: 'wx' })
    fs.chmodSync(root + path, 0o444)
  }
  // Validate both trees and publish the one-shot owner *before* claiming
  // the global UID. Any uncertainty after the claim deliberately fences it.
  // A second unit sharing this numeric uid could reach its peer via /proc.
  fs.mkdirSync(reservation, { mode: 0o700 })
  fs.mkdirSync(claim(id, token), { mode: 0o700 })
  for (const pid of fs.readdirSync('/proc').filter(v => /^\d+$/.test(v))) {
    try {
      const ids = read('/proc/' + pid + '/status').match(/^Uid:\s+([\d\t ]+)$/m)
      requireThat(ids && !ids[1].split(/\s+/).includes(String(uid)), 'reserved uid active')
    } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
  for (const [path, mode] of files) {
    fs.chmodSync(path, mode)
    fs.chownSync(path, uid, uid)
  }
  return { token, executable: '/opt/piib' + binary.slice(runtime.length) }
}

// This trusted preload runs before runner.mjs. It cannot release itself. An
// open descriptor for a root-created inode is the out-of-band canary receipt;
// no status, model output or writable file inside /work is taken as evidence.
const gate = `
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
assert.equal(process.cwd(), '/work')
assert.equal(process.env.HOME, '/work/home')
assert.equal(process.getuid(), 57193)
assert.equal(process.getgid(), 57193)
assert(process.getgroups().every(g => g === 57193))
for (const path of ['/bin/sh', '/usr/bin/systemctl', '/proc/1/root', '/etc/shadow', '/run/systemd/private',
  '/run/systemd/journal/socket', '/run/systemd/journal/dev-log', '/run/systemd/journal/stdout',
  '/run/dbus/system_bus_socket', '/run/user', '/var/lib/pi-instabox', '/sys/fs/cgroup'])
  assert.throws(() => fs.statSync(path), e => ['EACCES', 'ENOENT', 'EPERM'].includes(e.code))
for (const path of ['/.deny', '/opt/piib/.deny', '/dev/shm/.deny', '/dev/hugepages/.deny', '/run/.deny', '/tmp/.deny', '/var/tmp/.deny'])
  assert.throws(() => fs.writeFileSync(path, '', { flag: 'wx' }), e => ['EROFS', 'EACCES', 'ENOENT'].includes(e.code))
fs.writeFileSync('/work/.probe', '', { flag: 'wx' })
fs.unlinkSync('/work/.probe')
await assert.rejects(async () => {
  const unix = createServer().listen('/work/.probe')
  await once(unix, 'listening')
}, e => ['EPERM', 'EAFNOSUPPORT'].includes(e.code))
const loop = createServer().listen(0, '127.0.0.1')
await once(loop, 'listening')
loop.close()
const receipt = fs.openSync('/passed', 'r')
const cutoff = performance.now() + 10000
while (!fs.existsSync('/admit')) {
  assert(performance.now() < cutoff)
  await delay(30)
}
fs.closeSync(receipt)
`

const policy = {
  // A bare numeric User= still requires an NSS entry on systemd 257. Use a
  // transient principal, pin both numbers, and attest the effective IDs below.
  Type: 'exec', DynamicUser: 'yes', User: String(uid), Group: String(uid), WorkingDirectory: '/work',
  KillMode: 'control-group', SendSIGKILL: 'yes', Restart: 'no', NoNewPrivileges: 'yes',
  CapabilityBoundingSet: '', AmbientCapabilities: '', ProtectSystem: 'strict',
  PrivateDevices: 'yes', PrivateMounts: 'yes', PrivateUsers: 'yes', PrivateIPC: 'yes', PrivateNetwork: 'yes',
  ProtectControlGroups: 'yes', ProtectProc: 'invisible', ProcSubset: 'pid', RestrictAddressFamilies: 'AF_INET',
  ProtectKernelTunables: 'yes', ProtectKernelModules: 'yes', ProtectKernelLogs: 'yes', ProtectClock: 'yes',
  RestrictSUIDSGID: 'yes', RestrictRealtime: 'yes', LockPersonality: 'yes',
}
function command({ runtime, work, runner, testing }, { root, unit }, { token, executable }, seconds) {
  // Official npm node-linux-x64 binary on Debian/Ubuntu glibc. No host
  // /usr tree, shell, accounts, credential stores or service sockets.
  const libs = ['libc.so.6', 'libdl.so.2', 'libpthread.so.0', 'libm.so.6', 'librt.so.1', 'libstdc++.so.6', 'libgcc_s.so.1']
    .map(name => '/lib/x86_64-linux-gnu/' + name)
  libs.push('/lib64/ld-linux-x86-64.so.2')
  // Bind and mark executable only individual files. ExecPaths on a directory
  // creates a separate writable mount on systemd 257; a nested bind also
  // needs its own explicit noexec flag, even below a noexec root.
  const mounts = libs.map(path => fs.realpathSync(path) + ':' + path)
  mounts.push(runtime + executable.slice('/opt/piib'.length) + ':' + executable + ':norbind')
  const properties = [
    ...Object.entries(policy).map(([k, v]) => k + '=' + v),
    'RootDirectory=' + root, 'RuntimeMaxSec=' + seconds + 's', 'TimeoutStartSec=8s',
    'KillSignal=SIGKILL', 'TimeoutStopSec=1s', 'LimitCORE=0', 'UMask=0077',
    ...(testing ? ['TasksMax=32', 'MemoryMax=256M', 'MemorySwapMax=0', 'LimitFSIZE=1M'] : ['TasksMax=128']),
    'MountAPIVFS=yes', 'BindReadOnlyPaths=' + [runtime + ':/opt/piib:norbind', '/usr/bin/env', ...mounts].join(' '),
    'BindPaths=' + work + ':/work:norbind', 'ReadWritePaths=+/work', 'NoExecPaths=+/ +/work +/opt/piib',
    'ExecPaths=' + ['/usr/bin/env', ...libs, executable].map(p => '+' + p).join(' '),
    // systemd needs the guest's /run while constructing RootDirectory. Never
    // bind the host /run. Seal the guest path and mask service sockets.
    'ReadOnlyPaths=+/run',
    'InaccessiblePaths=+/sys -+/run/systemd/private -+/run/systemd/journal -+/run/dbus -+/run/user +/tmp +/var/tmp -+/dev/shm -+/dev/mqueue -+/dev/pts -+/dev/hugepages',
    'RestrictNamespaces=yes', 'SystemCallArchitectures=native', 'SystemCallErrorNumber=EPERM',
    'SystemCallFilter=~@mount @raw-io @reboot @swap @debug @module @keyring io_uring_setup io_uring_enter io_uring_register',
  ]
  return ['--system', '--quiet', '--pipe', '--wait', '--collect', '--no-ask-password',
    '--unit=' + unit, '--description=' + token, ...properties.map(p => '--property=' + p),
    '--', '/usr/bin/env', '-i', 'HOME=/work/home', 'TMPDIR=/work', 'PATH=/opt/piib/node_modules/.bin', 'PI_OFFLINE=1',
    node, '--import=file:///gate.mjs', '/opt/piib/' + runner]
}

function systemctl(action, unit, ...args) {
  return new Promise((resolve, reject) => {
    cp.execFile('/usr/bin/systemctl', ['--system', '--no-pager', '--no-ask-password', action, unit, ...args],
      { ...options, timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 32768 }, (error, text) => {
        if (error && !(action === 'show' && error.code === 4 && text.includes('LoadState=not-found')))
          reject(Error('Cannot inspect or stop service.'))
        else resolve(text)
      })
  })
}
const fields = ['Id', 'LoadState', 'ActiveState', 'SubState', 'Transient', 'Description', 'ControlGroup',
  'RootDirectory', 'RuntimeMaxUSec', 'MainPID', ...Object.keys(policy)]
async function inspect({ unit, group, root }, token) {
  const text = await systemctl('show', unit, '--all', '--property=' + fields.join(','))
  const info = Object.create(null)
  for (const line of text.trimEnd().split('\n')) {
    const i = line.indexOf('='), key = line.slice(0, i)
    requireThat(i > 0 && fields.includes(key) && !(key in info), 'invalid readback')
    info[key] = line.slice(i + 1)
  }
  requireThat(info.Id === unit, 'unit mismatch')
  if (info.LoadState === 'not-found' && info.ActiveState === 'inactive' && !info.ControlGroup) return null
  requireThat(['activating', 'active', 'deactivating', 'inactive', 'failed'].includes(info.ActiveState) &&
    info.LoadState === 'loaded' && info.Transient === 'yes' && info.Description === token &&
    info.RootDirectory === root && (info.ControlGroup === group ||
      (info.ControlGroup === '' && ['inactive', 'failed'].includes(info.ActiveState))), 'unbound service')
  return info
}

function populated({ unit }) {
  const dir = slice + '/' + unit
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    requireThat(fs.statfsSync(slice).type === 0x63677270 && read(slice + '/cgroup.controllers'), 'lost hierarchy')
    return false
  }
  const value = /^populated ([01])$/m.exec(read(dir + '/cgroup.events'))
  requireThat(value, 'unknown population')
  return value[1] === '1'
}

const same = (a, b) => {
  const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true })
  return x.ino === y.ino && x.dev === y.dev
}
function passed(proc, root) {
  return fs.readdirSync(proc + '/fd').some(fd => {
    try { return same(proc + '/fd/' + fd, root + '/passed') }
    catch (e) { if (e.code !== 'ENOENT') throw e }
  })
}
function verify(info, id, { work, runtime, testing }, seconds) {
  const time = [Math.floor(seconds / 3600) + 'h', Math.floor(seconds / 60) % 60 + 'min', seconds % 60 + 's']
    .filter(v => !v.startsWith('0')).join(' ')
  for (const [key, value] of Object.entries(policy)) requireThat(info[key] === value, 'unit policy: ' + key)
  requireThat(info.RuntimeMaxUSec === time, 'unit deadline')
  requireThat(info.SubState === 'running' && /^\d+$/.test(info.MainPID) && Number(info.MainPID) > 1, 'unit main process')
  const p = '/proc/' + info.MainPID
  if (!passed(p, id.root)) return false
  requireThat(populated(id) && read(p + '/cgroup') === '0::' + id.group &&
    read(slice + '/' + id.unit + '/cgroup.procs').split('\n').includes(info.MainPID), 'process cgroup')
  if (testing) {
    const group = slice + '/' + id.unit
    requireThat(read(group + '/pids.max') === '32' && read(group + '/memory.max') === '268435456' &&
      read(group + '/memory.swap.max') === '0' &&
      /^Max file size\s+1048576\s+1048576\s+bytes\s*$/m.test(read(p + '/limits')), 'test resource limits')
  }
  const status = Object.fromEntries(read(p + '/status').split('\n').map(row => row.split(/:\s*/, 2)))
  requireThat(['Uid', 'Gid'].every(k => status[k] === Array(4).fill(uid).join('\t')) &&
    ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].every(k => /^0+$/.test(status[k])) &&
    status.NoNewPrivs === '1' && status.Seccomp === '2', 'process privileges')
  requireThat(['mnt', 'net', 'user', 'ipc'].every(ns => !same(p + '/ns/' + ns, '/proc/self/ns/' + ns)) &&
    read(p + '/net/dev').split('\n').slice(2).map(row => row.split(':')[0].trim()).join() === 'lo', 'namespaces')
  const mount = new Map(read(p + '/mountinfo').split('\n').map(line => {
    const [, , , , path, flags] = line.split(' ')
    return [path, flags.split(',')]
  }))
  for (const [path, flags] of mount) {
    if (!/^\/(dev|proc)(?:\/|$)/.test(path) && path !== '/work')
      requireThat(flags.includes('ro'), 'unexpected writable mount')
  }
  requireThat(same(p + '/root', id.root) && same(p + '/root/work', work) && same(p + '/root/opt/piib', runtime) &&
    same(p + '/exe', runtime + '/node_modules/.bin/node') && mount.get('/')?.includes('ro') &&
    mount.get('/opt/piib')?.includes('noexec') && mount.get('/work')?.includes('rw') &&
    mount.get('/work').includes('noexec'), 'mounts')
  return true
}

async function finish(id, stop) {
  try {
    trustedDir(id.base)
    const token = read(id.base + '/owner')
    if (!uuid.test(token)) return false
    if (stop) fs.rmSync(id.base + '/permit', { force: true }) // atomically deny a racing ready()
    const until = performance.now() + 4000
    let sent = false
    do {
      const info = await inspect(id, token)
      if (!info || ['inactive', 'failed'].includes(info.ActiveState)) {
        // A missing unit BEFORE first observation may still be starting.
        if (populated(id)) return false
        if (sent) fs.writeFileSync(id.base + '/stopped', token, { mode: 0o600 })
        return fs.statSync(id.root + '/admit', { throwIfNoEntry: false })?.isFile() === true ||
          read(id.base + '/stopped') === token
      }
      if (!stop) return false
      if (!sent) {
        await systemctl('stop', id.unit)
        sent = true
      }
      await delay(50)
    } while (performance.now() < until)
  } catch {} // identity errors, timeouts and inaccessible cgroups are not successful stops
  return false
}

// The independent root guard must be armed before launch. Its receipt cannot
// be replaced with a PID, systemd-run exit code, or controller heartbeat.
export async function stopContained(binding) {
  try { return await finish(identity(binding), true) } catch { return false }
}

// Only a previously admitted, now drained service can yield the uid. Never
// remove the attempt directory: a delayed launch must not reuse its identity.
export async function releaseContained(binding) {
  try {
    const id = identity(binding)
    trustedDir(id.base)
    const token = read(id.base + '/owner')
    if (!uuid.test(token) || !fs.lstatSync(id.root + '/admit').isFile() || !await finish(id, false)) return false
    // Only the winner of this exact claim removal can remove the empty
    // reservation. A racing or stale releaser cannot touch a successor.
    fs.rmdirSync(claim(id, token))
    fs.rmdirSync(reservation)
    return true
  } catch { return false }
}

export async function launchContained({ jobId, epoch, deadline, runtime, work, testing = false }) {
  const id = identity({ jobId, epoch })
  const budget = deadline - Date.now(), cutoff = performance.now() + budget
  requireThat(Number.isSafeInteger(deadline) && budget >= startup + 1000 && budget <= 7200000, 'invalid deadline')
  requireThat(typeof testing === 'boolean', 'invalid service type')
  const trees = { runtime, work, testing, runner: testing ? 'test-runner.mjs' : 'runner.mjs' }
  const owner = prepare(trees, id)
  const left = () => Math.min(deadline - Date.now(), cutoff - performance.now())
  const available = Math.floor((left() - startup) / 1000)
  const seconds = testing ? Math.min(available, 50) : available
  requireThat(seconds > 0, 'insufficient time')
  const child = cp.spawn('/usr/bin/systemd-run', command(trees, id, owner, seconds), { ...options, stdio: 'pipe' })
  let failed = false
  child.once('error', () => { failed = true })
  const stop = () => finish(id, true)
  async function ready() {
    try {
      while (left() > available * 1000 && !failed && child.exitCode === null && child.signalCode === null) {
        const info = await inspect(id, owner.token)
        if (info?.ActiveState === 'active' && verify(info, id, trees, seconds)) {
          requireThat(left() > available * 1000, 'late start')
          fs.renameSync(id.base + '/permit', id.root + '/admit')
          return
        }
        await delay(80)
      }
      throw Error('Containment unavailable: service did not pass admission.')
    } catch (error) {
      await stop()
      throw error
    }
  }
  return { child, ready, stop, quiescent: () => finish(id, false) }
}
