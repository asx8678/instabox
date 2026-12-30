import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloneProbeScript, probeRecord } from '../../clone-probe.js'
import { allocateWorker, manage } from '../../manager.js'
import { scripts } from '../../recipes.js'
import { scopeKey } from '../../registry.js'
import { digest } from '../../storage.js'
import { verifiedOutput } from './gdp.mjs'
import { networkPolicy, proxyFixture } from './proxy.mjs'

export const scope = { endpoint: 'https://fixture.invalid', account: '7', workspace: 'org_test' }
const pin = 'cf12bcd6fd2a68d0200040a2ab0567f8c2f69838'
const yes = async () => true

// A private registry and a fake provider only. The scripts go to a recorder,
// never to a shell. Inspect the reservation at the side-effect boundary.
export function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'piib-promote-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const db = () => JSON.parse(readFileSync(join(home, 'registry.json'))).scopes[scopeKey(scope)]
  const machines = new Map(), snapshots = [], creates = [], probes = [], flags = {}
  let next = 0
  async function run(args, { input, signal }) {
    assert.ok(!existsSync(join(home, 'operation.lock')))
    signal?.throwIfAborted()
    const [cmd, id] = args, arg = flag => args[args.indexOf(flag) + 1]
    if (cmd === 'templates') return { templates: [{ id: 'agent-browser', version: '2027.1', creatable: true }] }
    if (cmd === 'create') {
      const op = db().operations[0], step = op.steps.at(-1)
      assert.equal(step.status, 'dispatching')
      assert.deepEqual(step.args, args)
      assert.equal(step.requestDigest, digest(JSON.stringify(args)))
      assert.equal(arg('--idempotency-key'), op.intent.request.key)
      assert.equal(arg('--secrets'), flags.autonomous ? 'PIIB_DEEPSEEK' : 'none')
      if (flags.autonomous) assert.equal(arg('--allow-domain'), 'api.deepseek.com')
      assert.ok(args.includes('--no-vault'))
      const vm = {
        id: 'm_' + ++next, name: arg('--name'), metadata: { piib: arg('--meta').slice(5) },
        orgId: arg('--org'), state: 'running', runtime: { ready: true }, vault: false,
        template: { id: 'agent-browser', version: '2027.1' }, spec: { vcpus: 4, memMiB: 8192 },
        deleteAt: new Date(Date.now() + parseInt(arg('--delete-after')) * 60_000).toISOString(),
      }
      if (args.includes('--auto-suspend')) {
        assert.equal(arg('--auto-suspend'), '10m')
        vm.autoSuspendAfterSeconds = 600
      }
      if (args.includes('--snapshot')) {
        assert.equal(arg('--vcpus'), '4')
        assert.equal(arg('--mem-mib'), '8192')
        vm.snapshot = { id: arg('--snapshot') }
        Object.assign(vm, flags.machine)
      }
      if (flags.autonomous) vm.networkPolicy = networkPolicy
      machines.set(vm.id, vm)
      creates.push(op.intent.request)
      if (flags.lost) throw Error('Lost create reply')
      return structuredClone(vm)
    }
    if (cmd === 'get') return { ...machines.get(id), ...flags.get }
    if (cmd === 'ls') return structuredClone([...machines.values()])
    if (cmd === 'resume') {
      const vm = machines.get(id), op = db().operations[0]
      assert.equal(op.steps.at(-1).status, 'dispatching')
      assert.deepEqual(op.steps.at(-1).args, args)
      assert.deepEqual(args, ['resume', id, '--no-vault', '--json'])
      assert.ok(['suspended', 'paused'].includes(vm.state))
      flags.resumes = (flags.resumes ?? 0) + 1
      Object.assign(vm, { state: 'running', runtime: { ready: true } }, flags.afterWake)
      if (flags.lostResume) throw Error('Lost resume reply')
      return structuredClone(vm)
    }
    if (cmd === 'secrets' && flags.autonomous) {
      const { list, show } = proxyFixture(scope.workspace)
      if (id === 'ls') return list
      assert.equal(id, 'show')
      assert.ok(machines.has(args[2]))
      return show
    }
    if (cmd === 'secrets') return { secrets: [], envSecrets: [], directSecrets: [], items: [], ...flags.delivery }
    if (cmd === 'exec') {
      const ok = { exitCode: 0, timedOut: false, truncated: false }
      if (input.includes('entry.mjs diagnose')) {
        const { releaseDigest } = await import('../../release.js')
        return { ...ok, stdout: JSON.stringify({ isolated: flags.isolation ?? releaseDigest() }) + '\n' }
      }
      if (input.includes('PIIB_INSTALLED')) return { ...ok, stdout: 'PIIB_INSTALLED\n' }
      const from = machines.get(id).snapshot?.id
      const item = db().snapshots.find(s => s.id === from)
      if (input.includes('PIIB_VERIFIED')) {
        if (item) assert.equal(input, scripts(item.spec).verify + '\n')
        const stdout = verifiedOutput(input).replace('unknown', flags.unknown ? 'unknown' : pin)
        return { ...ok, stdout: flags.changed ? stdout.replace('b'.repeat(64), 'a'.repeat(64)) : stdout, ...flags.verify }
      }
      const nonce = JSON.parse(input.match(/^\{.*"nonce".*\}$/m)[0]).nonce
      assert.equal(input, cloneProbeScript(item.spec, nonce) + '\n')
      probes.push(nonce)
      flags.abort?.abort()
      const line = probeRecord(item.spec, flags.stale ? '0'.repeat(32) : nonce, flags.inventory ?? 'a'.repeat(64))
      return { ...ok, stdout: flags.extra ? line + line : line, ...flags.probe }
    }
    if (cmd === 'snapshot' && id === 'save') {
      const saved = { id: 'sn_' + ++next, name: arg('--name'), status: 'ready',
        sourceMachineId: args[2], orgId: scope.workspace, sizeLocked: true }
      snapshots.push(saved)
      return saved
    }
    if (cmd === 'snapshot' && id === 'ls') return structuredClone(snapshots)
    if (cmd === 'rm') return flags.removal ?? { id, deleted: machines.delete(id) }
    throw Error('Unexpected call: ' + cmd)
  }
  run.scope = async () => flags.scope ?? scope
  const call = (action, target, options) => manage({ action, target }, { home, run, confirm: yes, ...options })
  const build = async () => (await call('build', 'fabric', { confirm: async text => {
    assert.match(text, /\/opt\/pi-instabox via sudo/)
    return true
  } })).snapshot
  const promote = (id, confirm = yes, signal) => call('promote', id, { confirm, signal })
  const worker = (pin, options) => allocateWorker({ home, run, confirm: yes, preview: 'Fixture preview',
    jobId: randomUUID(), snapshotId: pin.id, imageDigest: pin.digest, validate: async () => {}, ...options })
  return { run, build, promote, call, worker, machines, snapshots, creates, probes, flags, home, db }
}

