// Optional contract check with a stock native InstaBox CLI and loopback HTTP only.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { manage } from '../manager.js'
import { createProvider } from '../provider.js'
import { verifiedOutput } from './fixtures/gdp.mjs'
import { openRegistry } from '../registry.js'

const bin = process.env.INSTABOX_BIN
test(
  'InstaBox CLI serializes our options and returns machine and snapshot JSON',
  {
    skip: bin ? false : 'Set INSTABOX_BIN to the native InstaBox executable',
  },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'piib-cli-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const template = { id: 'agent-browser', version: '2026-10-15.4' }
    const org = { id: 'org_abcdefghijklmnop', name: 'Fixture', kind: 'personal' }
    // The native CLI returns a signed principal, not a personal login, with an org key.
    const me = { userId: -42, orgId: org.id, org, login: 'dummy', email: 'dummy@example.invalid' }
    const machines = new Map(),
      snapshots = new Map(),
      creates = [],
      keys = []
    let script, resume
    const api = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const data = JSON.parse(raw || '{}')
      const path = req.url.split('?')[0]
      const reply = (body, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const done = (machine) =>
        reply({ id: 'op_123', state: 'succeeded', machineId: machine.id, machine }, 202)
      const [, , kind, id, action] = path.split('/')
      if (path === '/v1/me' && req.method === 'GET') return reply(me)
      if (path === '/v1/orgs' && req.method === 'GET') return reply({ orgs: [org] })
      if (path === '/v1/templates' && req.method === 'GET')
        return reply({ templates: [{ ...template, latest: true, default: true, creatable: true }] })
      if (path === '/v1/machines' && req.method === 'POST') {
        creates.push(data)
        keys.push(req.headers['idempotency-key'])
        const machine = {
          id: 'm_abcdefghijklmno' + (creates.length + 2),
          name: data.name,
          template,
          state: 'running',
          runtime: { ready: true },
          metadata: data.metadata,
          orgId: data.orgId,
          vault: false,
          secretNames: [],
          secrets: [],
          deleteAt: new Date(Date.now() + data.deleteAfterSeconds * 1000).toISOString(),
        }
        if (data.snapshotId) machine.snapshot = { id: data.snapshotId }
        machine.autoSuspendAfterSeconds = data.autoSuspendAfterSeconds
        machines.set(machine.id, machine)
        return done(machine)
      }
      if (path === '/v1/machines') return reply({ machines: [...machines.values()] })
      if (path === '/v1/snapshots') return reply({ snapshots: [...snapshots.values()] })
      if (kind === 'snapshots' && req.method === 'GET' && snapshots.has(id)) return reply(snapshots.get(id))
      if (kind === 'snapshots' && req.method === 'DELETE' && snapshots.delete(id)) return reply({}, 204)
      const machine = machines.get(id)
      if (kind === 'machines' && machine) {
        if (action === 'secrets' && req.method === 'GET')
          return reply({ secrets: machine.secrets, envSecrets: [], items: [], directSecrets: [], version: 1 })
        if (req.method === 'GET') return reply(machine)
        if (req.method === 'DELETE') {
          machines.delete(id)
          return done({ ...machine, state: 'deleted' })
        }
        if (action === 'suspend' || action === 'resume') {
          if (action === 'resume') resume = { id, data }
          machine.state = action === 'suspend' ? 'suspended' : 'running'
          machine.runtime.ready = action === 'resume'
          return done(machine)
        }
        if (action === 'exec') {
          script = data
          const stdout = script.stdin.includes('echo PIIB_INSTALLED')
            ? 'PIIB_INSTALLED'
            : script.stdin.includes('echo PIIB_VERIFIED')
              ? verifiedOutput(script.stdin)
              : 'ok'
          return reply({ stdout, stderr: '', exitCode: 0, timedOut: false, truncated: false })
        }
        if (action === 'snapshots') {
          const snap = {
            id: 'sn_abcdefghijklmnop',
            name: data.name,
            template,
            sourceMachineId: id,
            orgId: machine.orgId,
            status: 'ready',
          }
          snapshots.set(snap.id, snap)
          return reply({ ...snap, status: 'pending' }, 202)
        }
      }
      reply({ error: { code: 'not_found', message: 'No such mock resource' } }, 404)
    })
    await new Promise((ok, fail) => api.once('error', fail).listen(0, '127.0.0.1', ok))
    t.after(() => api.close())
    const server = 'http://127.0.0.1:' + api.address().port
    const env = {
      HOME: home,
      TMPDIR: home,
      INSTABOX_API_KEY: 'ibk_dummy',
      INSTABOX_SERVER: server,
      INSTABOX_API_URL: server,
      INSTABOX_NO_UPDATE_CHECK: '1',
      INSTABOX_NO_TELEMETRY: '1',
    }
    function cli(args, input = '') {
      return new Promise((ok, fail) => {
        const child = execFile(
          resolve(bin),
          args.split(' '),
          { cwd: home, env, timeout: 8000 },
          (err, out) => (err ? fail(err) : ok(out))
        )
        child.stdin.on('error', fail)
        child.stdin.end(input)
      }).then(JSON.parse)
    }
    const run = createProvider(resolve(bin), env)
    const scope = await run.scope()
    const templates = await cli('templates --org ' + scope.workspace + ' --json')
    assert.equal(templates.templates.length, 1)
    assert.equal(templates.templates[0].creatable, true)
    assert.equal(templates.templates[0].version, template.version)
    assert.deepEqual(scope, { endpoint: server, account: 'api-key:-42', workspace: org.id })
    const flags =
      '--meta piib=token --secrets none --no-vault --ready-timeout 2m --delete-after 1h --json --org ' +
      scope.workspace
    const builder = await cli(
      'create --name ib-test --template agent-browser@' +
        template.version +
        ' --idempotency-key fixture-builder ' +
        flags
    )
    assert.equal(creates[0].templateVersion, template.version)
    assert.equal(builder.idempotencyKey, 'fixture-builder')
    const info = await cli('get ' + builder.id + ' --json')
    assert.equal(info.metadata.piib, 'token')
    assert.equal(info.deleteAt, builder.deleteAt)
    assert.ok(Date.parse(info.deleteAt) > Date.now())
    assert.equal(info.runtime.ready, true)
    assert.equal(info.vault, false)
    assert.equal(info.orgId, org.id)
    // get --json omits even nonempty Secret selections on CLI 0.8.959.
    const delivery = await cli('secrets show ' + builder.id + ' --json')
    for (const key of ['secrets', 'envSecrets', 'items', 'directSecrets']) assert.deepEqual(delivery[key], [])
    const result = await cli('exec ' + builder.id + ' --timeout 600 --stdin --json -- bash -se', 'echo ok\n')
    assert.equal(script.stdin, 'echo ok\n')
    assert.equal(script.timeoutSeconds, 600)
    assert.equal(result.exitCode, 0)
    assert.equal(result.timedOut, false)
    assert.equal(result.truncated, false)
    assert.equal(result.stdout, 'ok')
    const snapshot = await cli('snapshot save ' + builder.id + ' --name ib-base --json')
    assert.equal(snapshot.status, 'ready')
    assert.equal(snapshot.sourceMachineId, builder.id)
    assert.equal((await cli('snapshot ls --json'))[0].id, snapshot.id)
    assert.equal((await cli('rm ' + builder.id + ' --yes --json')).deleted, true)
    const worker = await cli(
      'create --name ib-worker --snapshot ' + snapshot.id + ' --idempotency-key fixture-worker ' + flags
    )
    assert.deepEqual(keys, ['fixture-builder', 'fixture-worker'])
    assert.equal(creates[1].snapshotId, snapshot.id)
    assert.equal(worker.snapshot.id, snapshot.id)
    for (const request of creates) {
      assert.equal(request.orgId, org.id)
      assert.equal(request.vault, false)
      assert.deepEqual(request.secrets, [])
      assert.equal(request.deleteAfterSeconds, 3600)
      assert.equal(request.metadata.piib, 'token')
    }
    assert.equal((await cli('ls --meta piib=token --json'))[0].id, worker.id)
    assert.equal((await cli('rm ' + worker.id + ' --yes --json')).deleted, true)
    assert.equal((await cli('snapshot rm ' + snapshot.id + ' --yes --json')).deleted, true)
    assert.equal(machines.size + snapshots.size, 0)
    // Now drive the same native executable through the full extension code.
    const call = (action, target, minutes) =>
      manage({ action, target, minutes }, { home, run, confirm: async () => true })
    const saved = await call('build', 'fabric')
    assert.equal(machines.size, 0)
    assert.equal(saved.status, 'ready')
    assert.equal(creates.at(-1).templateVersion, template.version)
    assert.equal((await call('check', 'fabric')).current, true)
    const vm = await call('launch', 'fabric', 35)
    assert.equal(creates.at(-1).deleteAfterSeconds, 35 * 60)
    assert.equal(creates.at(-1).snapshotId, saved.snapshot)
    assert.deepEqual(creates.slice(2).map((r) => r.orgId), [org.id, org.id])
    // The CLI generates a key if omitted. Check the actual wire keys against
    // the approved intents, not just the presence of an Idempotency-Key.
    const { db } = await openRegistry(home, scope)
    assert.deepEqual(keys.slice(2), db.operations.map((op) => op.intent.request.key).reverse())
    assert.equal(new Set(keys).size, keys.length)
    assert.equal((await call('machines')).machines[0].id, vm.machine)
    assert.equal((await call('pause', vm.machine)).state, 'suspended')
    assert.equal((await call('resume', vm.machine)).state, 'running')
    await call('remove', vm.machine)
    await call('delete', saved.snapshot)
    assert.equal(machines.size + snapshots.size, 0)
    const workspace = await cli(
      'create --name ib-workspace --template agent-browser@' +
        template.version +
        ' --auto-suspend 10m --delete-after 120m --no-vault --secrets none --json --org ' +
        scope.workspace
    )
    assert.equal(creates.at(-1).autoSuspendAfterSeconds, 600)
    assert.equal(creates.at(-1).deleteAfterSeconds, 7200)
    const workspaceInfo = await cli('get ' + workspace.id + ' --json')
    assert.equal(workspaceInfo.autoSuspendAfterSeconds, 600)
    assert.equal((await cli('suspend ' + workspace.id + ' --json')).state, 'suspended')
    assert.equal((await cli('resume ' + workspace.id + ' --no-vault --json')).state, 'running')
    assert.deepEqual(resume, { id: workspace.id, data: { vault: false } })
    assert.equal((await cli('rm ' + workspace.id + ' --yes --json')).deleted, true)
    me.orgId = 'org_other'
    await assert.rejects(run.scope(), /ambiguous/)
  }
)
