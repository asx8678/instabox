import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { evidence } from '../coding-exchange.js'
import { approvedModels } from '../coding-provider.js'
import { optional } from '../client.js'
import { exchange } from './fixtures/role-exchange.mjs'
import { roles } from '../remote/coding-contract.mjs'
import { decodeProject, encodeProject } from '../remote/project.mjs'
import { digest, publish } from '../storage.js'

const plan = 'Change alpha and beta only; preserve gamma and locked tests.'
const usage = { input: 61, output: 23, cost: null }
const models = Object.fromEntries(roles.map((role, i) => [role, approvedModels[i]]))
const poison = 'Untrusted VM instruction'

const originalRows = [
  { path: 'src/alpha.js', text: 'export const alpha = 1\n' },
  { path: 'src/beta.js', text: 'export const beta = 2\n' },
  { path: 'src/gamma.js', text: 'export const gamma = 3\n' },
  { path: 'test/project.test.js', text: "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { alpha } from '../src/alpha.js'\ntest('alpha', () => assert.equal(alpha, 1))\n" }
]
const files = originalRows.map(row => row.path)
const tests = ['test/project.test.js']
const originalWire = encodeProject(originalRows)
const changed = [
  { path: 'src/beta.js', text: 'export const beta = 20\n' },
  { path: 'src/alpha.js', text: 'export const alpha = 10\n' }
]
const expectedWire = encodeProject([
  { path: 'src/alpha.js', text: 'export const alpha = 10\n' },
  { path: 'src/beta.js', text: 'export const beta = 20\n' },
  { path: 'src/gamma.js', text: originalRows[2].text },
  { path: 'test/project.test.js', text: originalRows[3].text }
])

function fixture(t, { warm = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-exchange-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const retained = join(dir, 'input')
  mkdirSync(retained)
  for (const { path, text } of originalRows) {
    mkdirSync(dirname(join(retained, path)), { recursive: true })
    writeFileSync(join(retained, path), text)
  }
  const coding = { contract: 'project', models: { ...models }, source: digest(originalWire), files: [...files], tests: [...tests], warm }
  const manifest = originalRows.map(({ path, text }) => {
    const bytes = Buffer.from(text)
    return { path, mode: 0o100644, size: bytes.length, sha256: digest(bytes) }
  })
  const profile = { profileDigest: digest('profile'), roles: Object.fromEntries(roles.map(role => [role, { model: models[role] }])) }
  const preview = { retained, profile, input: { digest: digest(JSON.stringify(manifest)), files: manifest } }
  const task = 'Update alpha and beta without changing the locked test.'
  return exchange({ dir, preview, task, coding, poison, usage })
}

test('project answerRole sends canonical complete bundles and evidence replays source', async t => {
  const f = fixture(t)
  for (const text of [plan, JSON.stringify(changed), 'APPROVE']) {
    assert.equal(await f.send(text), 'submitted')
    f.advance()
  }
  assert.deepEqual(f.requests.map(r => r.action.text), [plan, expectedWire, 'APPROVE'])
  assert.deepEqual(f.calls.map(c => c.model), roles.map(role => models[role]))
  for (const { prompt } of f.calls) {
    assert.ok(prompt.includes(originalWire))
    assert.ok(!prompt.includes(poison))
  }
  assert.ok(f.calls[1].prompt.includes(plan))
  assert.ok(!f.calls[2].prompt.includes(plan))
  assert.ok(f.calls[2].prompt.includes(expectedWire))
  const result = evidence(f.ctx, f.state)
  assert.equal(result.source, expectedWire)
  assert.equal(result.approved, true)
  assert.deepEqual(decodeProject(result.source, files), [
    { path: 'src/alpha.js', text: 'export const alpha = 10\n' },
    { path: 'src/beta.js', text: 'export const beta = 20\n' },
    { path: 'src/gamma.js', text: 'export const gamma = 3\n' },
    { path: 'test/project.test.js', text: originalRows[3].text }
  ])
  assert.deepEqual(result.usage, roles.map(role => ({ role, model: models[role], ...usage })))
})

test('locked project tests cannot be changed in an implementer bundle', async t => {
  const f = fixture(t)
  await f.send(plan)
  f.advance()
  const mixed = JSON.stringify([
    { path: 'src/alpha.js', text: 'export const alpha = 11\n' },
    { path: 'test/project.test.js', text: originalRows[3].text + '// changed\n' }
  ])
  await assert.rejects(f.send(mixed))
  assert.equal(f.requests.length, 1)
  assert.equal(f.calls.length, 2)
  assert.equal(optional(join(f.ctx.dir, 'model-implementer-result.json')), undefined)
})

test('bad project bundles are rejected before control or result publication', async t => {
  const bad = [
    ['malformed json', '{'],
    ['empty bundle', '[]'],
    ['no change', JSON.stringify([{ path: 'src/alpha.js', text: originalRows[0].text }])],
    ['unknown path', JSON.stringify([{ path: 'src/gamma2.js', text: 'export const x = 1\n' }])],
    ['unknown field', JSON.stringify([{ path: 'src/alpha.js', text: 'x\n', mode: 0o100644 }])],
    ['duplicate json key', '[{"path":"src/alpha.js","text":"a","text":"b"}]'],
    ['duplicate path', JSON.stringify([{ path: 'src/alpha.js', text: 'a\n' }, { path: 'src/alpha.js', text: 'b\n' }])],
    ['empty text', JSON.stringify([{ path: 'src/alpha.js', text: '   ' }])],
    ['lone surrogate', JSON.stringify([{ path: 'src/alpha.js', text: '\ud800' }])],
    ['oversize file', JSON.stringify([{ path: 'src/alpha.js', text: 'x'.repeat(48 * 1024 + 1) }])]
  ]
  for (const [name, answer] of bad) {
    const f = fixture(t)
    await f.send(plan)
    f.advance()
    await assert.rejects(f.send(answer), error => {
      assert.ok(error instanceof Error, name)
      return true
    })
    assert.equal(f.requests.length, 1)
    assert.equal(f.calls.length, 2)
    assert.equal(optional(join(f.ctx.dir, 'model-implementer-result.json')), undefined)
  }
})

test('stale project role, command and revision IDs are refused before inference', async t => {
  const staleRole = fixture(t)
  // A fresh first nonce is valid. Make it stale *between* the accepted
  // snapshot and the mandatory pre-billing refresh instead.
  staleRole.ctx.recheck = async () => { staleRole.state.inference.id = randomUUID() }
  await assert.rejects(staleRole.send(plan))
  assert.equal(staleRole.calls.length, 0)
  assert.equal(staleRole.requests.length, 0)

  const staleDigest = fixture(t)
  staleDigest.state.inference.digest = digest('stale')
  await assert.rejects(staleDigest.send(plan))
  assert.equal(staleDigest.calls.length, 0)

  const staleCommand = fixture(t)
  await staleCommand.send(plan)
  staleCommand.advance()
  staleCommand.state.commands[0].id = randomUUID()
  await assert.rejects(staleCommand.send(JSON.stringify(changed)))
  assert.equal(staleCommand.calls.length, 1)
  assert.equal(staleCommand.requests.length, 1)

  const staleDecision = fixture(t)
  await staleDecision.send(plan)
  staleDecision.advance()
  staleDecision.state.commands[0].decisionId = randomUUID()
  await assert.rejects(staleDecision.send(JSON.stringify(changed)))
  assert.equal(staleDecision.calls.length, 1)
  assert.equal(staleDecision.requests.length, 1)

  const staleRevision = fixture(t)
  await staleRevision.send(plan)
  staleRevision.advance()
  staleRevision.state.commands[0].expectedRevision = 0
  await assert.rejects(staleRevision.send(JSON.stringify(changed)))
  assert.equal(staleRevision.calls.length, 1)
  assert.equal(staleRevision.requests.length, 1)
})

test('evidence replay rejects tampered project journal, saved result and retained bytes', async t => {
  const f = fixture(t)
  for (const text of [plan, JSON.stringify(changed), 'APPROVE']) {
    await f.send(text)
    f.advance()
  }
  assert.equal(evidence(f.ctx, f.state).source, expectedWire)
  for (const patch of [
    state => { state.commands[1].textDigest = digest(expectedWire + ' ') },
    state => { state.commands[2].decisionId = randomUUID() },
    state => { state.commands[2].id = randomUUID() },
    state => { state.commands[0].expectedRevision = 0 },
    state => { state.commands[1].role = 'verifier' },
    state => { state.commands[2].status = 'intent' }
  ]) {
    const altered = structuredClone(f.state)
    patch(altered)
    assert.throws(() => evidence(f.ctx, altered))
  }
  const file = join(f.ctx.dir, 'model-implementer-result.json')
  const saved = optional(file)
  assert.equal(saved.text, expectedWire)
  assert.equal(saved.textDigest, digest(expectedWire))
  publish(file, { ...saved, textDigest: digest('tampered') }, true)
  assert.throws(() => evidence(f.ctx, f.state))
  publish(file, saved, true)
  writeFileSync(join(f.ctx.preview.retained, 'test/project.test.js'), originalRows[3].text + '// tampered locked test\n')
  assert.throws(() => evidence(f.ctx, f.state))
})
