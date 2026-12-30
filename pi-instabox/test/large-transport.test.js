import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { envelope, request, stage } from '../protocol.js'
import { allowed } from '../remote/coding-contract.mjs'
import { encodeProject } from '../remote/project.mjs'
import { digest, publish } from '../storage.js'
import { packInput } from '../transfer.js'
import { transport } from '../transport.js'
import { manifestTree } from '../workspace.js'

const machine = 'm_test'
const models = { main: allowed[0], implementer: allowed[0], verifier: allowed[1] }
const receipt = value => ({ exitCode: 0, timedOut: false, truncated: false, stderr: '', stdout: JSON.stringify(value) })

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'large-job-')))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const repo = join(root, 'repo'), dir = join(root, 'job'), jobId = randomUUID()
  mkdirSync(repo)
  const rows = [{ path: 'a.txt', text: 'a'.repeat(49152) }, { path: 'b.txt', text: 'b' }]
  for (const { path, text } of rows) writeFileSync(join(repo, path), text)
  writeFileSync(join(repo, 'unselected.css'), 'x'.repeat(50000))
  const tree = await manifestTree(repo), archive = await packInput(repo, tree, join(root, 'input.bin'))
  const coding = { contract: 'project', models, files: rows.map(r => r.path), tests: [], warm: false,
    source: digest(encodeProject(rows)) }
  const release = digest('release')
  const admit = async changes => {
    const { input, binding } = envelope({ jobId, task: 'Update files', machineId: machine, tag: 'a'.repeat(16),
      profileDigest: digest('profile'), imageDigest: digest('image'), inputDigest: tree.digest, releaseDigest: release,
      archive, deadline: Date.now() + 300000, coding: { ...coding, ...changes } })
    writeFileSync(join(root, 'input.json'), JSON.stringify(input))
    await stage(changes ? join(root, randomUUID()) : dir, root, jobId, binding, release)
    return { binding, input }
  }
  return { dir, jobId, admit }
}

test('stage authenticates a 48 KiB selection within the untouched full archive', async t => {
  const { dir, admit } = await fixture(t)
  await assert.rejects(admit({ source: digest('other') }))
  await assert.rejects(admit({ files: ['a.txt', 'missing.txt'] }))
  const { input } = await admit()
  assert.equal((await manifestTree(join(dir, 'work/repo'))).digest, input.inputDigest)
})

test('oversized escaped implementation: authenticated immutable parts, one control and no partial dispatch', async t => {
  const { dir, jobId, admit } = await fixture(t)
  const { binding, input } = await admit(), decisionId = randomUUID(), id = randomUUID()
  const state = { ...binding, diagnostic: false, accepted: { disposition: 'started' }, execution: 'running',
    deadline: input.deadline, revision: 1, events: [{ seq: 1 }], commands: [],
    inference: { id: decisionId, role: 'implementer', model: models.implementer, digest: input.coding.source } }
  publish(join(dir, 'journal.json'), state)
  const text = encodeProject([{ path: 'a.txt', text: '"'.repeat(48000) }, { path: 'b.txt', text: '\\'.repeat(17000) }])
  const control = { kind: 'control', binding, revision: 1, id, action: { kind: 'model', decisionId, text } }
  assert.ok(Buffer.byteLength(JSON.stringify(control)) > 128 * 1024)
  const calls = [], submit = body => request(dir, jobId, body)
  assert.throws(() => submit(control))
  const wire = transport(async (args, opts) => {
    assert.ok(Buffer.byteLength(opts.input) <= 128 * 1024)
    const body = JSON.parse(opts.input)
    calls.push(body)
    assert.deepEqual(readdirSync(join(dir, 'inbox')), [])
    const result = submit(body)
    if (body.index === 0) {
      assert.throws(() => submit({ kind: 'control', binding, revision: 1, id, payload: body.payload }))
      assert.deepEqual(readdirSync(join(dir, 'inbox')), [])
    }
    return receipt(result)
  }, machine, jobId)
  assert.deepEqual(await wire.request(control), { submitted: id })
  assert.deepEqual(calls.map(c => c.kind), ['control-part', 'control-part', 'control'])
  const [first, second, final] = calls
  assert.equal(final.action, undefined)
  assert.equal(JSON.parse(readFileSync(join(dir, 'inbox', id))).text, text)
  assert.deepEqual(submit(first), submit(first))
  assert.throws(() => submit({ ...first, data: 'AAAA' + first.data.slice(4) }))
  assert.throws(() => submit({ ...second, id: randomUUID() }))
  assert.throws(() => submit({ ...final, revision: 2 }))
  assert.throws(() => submit({ ...final, payload: { ...final.payload, decisionId: randomUUID() } }))
  assert.throws(() => submit({ ...first, binding: { ...binding, lease: randomUUID() } }))
  assert.throws(() => submit({ ...final, action: { kind: 'cancel' } }))
  assert.deepEqual(readdirSync(join(dir, 'inbox')), [id])
  let attempts = 0
  const failed = transport(async () => {
    attempts++
    return receipt({ index: 0, digest: digest('wrong') })
  }, machine, jobId)
  await assert.rejects(failed.request(control))
  assert.equal(attempts, 1)
  await assert.rejects(wire.request({ ...control, action: { kind: 'steer', text: 'x'.repeat(131073) } }))
  assert.equal(calls.length, 3)
})

test('only autonomous start preserves the named proxy variable', async () => {
  for (const autonomous of [false, true]) {
    const calls = []
    const wire = transport(async args => {
      calls.push(args)
      return args.includes('start') ? { jobId: 'abc', pid: 7 } : receipt({ version: 1 })
    }, machine, randomUUID(), undefined, autonomous)
    await wire.start()
    await wire.request({ kind: 'hello' })
    const sudo = args => args.slice(args.indexOf('sudo'), args.indexOf('sudo') + (args.includes('start') && autonomous ? 4 : 3))
    assert.deepEqual(sudo(calls[0]), ['sudo', '-n', ...(autonomous ? ['--preserve-env=PIIB_DEEPSEEK'] : []), '--'])
    assert.deepEqual(sudo(calls[1]), ['sudo', '-n', '--'])
  }
})
