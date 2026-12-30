import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claimJob, openJournal, submit, viewJob } from '../jobs.js'
import { envelope, request } from '../protocol.js'
import { allowed, autonomousModels, roles, route, validCoding } from '../remote/coding-contract.mjs'
import { encodeProject } from '../remote/project.mjs'
import { digest, publish } from '../storage.js'

const connectedModels = Object.freeze({
  main: allowed[0],
  implementer: allowed[0],
  verifier: allowed[1],
})

function project(extra = {}) {
  const wire = encodeProject([{ path: 'README.md', text: 'hello\n' }])
  return {
    contract: 'project',
    models: { ...connectedModels },
    source: digest(wire),
    files: ['README.md'],
    tests: [],
    warm: false,
    ...extra,
  }
}

function autonomous(extra = {}) {
  return project({ models: { ...autonomousModels }, autonomous: true, ...extra })
}

function envelopeArgs(coding) {
  const task = 'Complete the coding task.'
  return {
    jobId: randomUUID(), task, machineId: 'm_test', tag: '0123456789abcdef',
    profileDigest: digest('profile'), imageDigest: digest('image'),
    inputDigest: digest('input'), releaseDigest: digest('release'),
    archive: { digest: digest('archive'), size: 1 },
    deadline: Date.now() + 120_000,
    coding,
  }
}

function inboxJob(t, coding) {
  const root = mkdtempSync(join(tmpdir(), 'piib-autonomous-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'vm')
  mkdirSync(dir, { mode: 0o700 })
  const args = envelopeArgs(coding)
  const { input, binding } = envelope(args)
  publish(join(dir, 'input.json'), input)
  assert.ok(claimJob(dir, binding.envelopeDigest))
  const journal = openJournal(dir, binding.envelopeDigest)
  const inference = { id: randomUUID(), role: 'main', model: coding.models.main, digest: coding.source }
  journal.record('ready', {
    execution: 'running', accepted: { disposition: 'started' }, inference,
  })
  mkdirSync(join(dir, 'inbox'), { mode: 0o700 })
  return { dir, binding, journal, coding, inference, snapshot: () => viewJob(dir, binding) }
}

test('autonomous model contract is exact, fixed and project-only', () => {
  assert.ok(Object.isFrozen(autonomousModels))
  assert.deepEqual({ ...autonomousModels }, {
    main: 'deepseek/deepseek-flash',
    implementer: 'deepseek/deepseek-flash',
    verifier: 'deepseek/deepseek-v4-pro',
  })
  assert.deepEqual(Object.keys(autonomousModels).sort(), ['implementer', 'main', 'verifier'])
  assert.deepEqual(roles, ['main', 'implementer', 'verifier'])
  const coding = autonomous()
  assert.ok(validCoding(coding))
  assert.deepEqual(route(coding, 'main'), { provider: 'piib-main', id: 'deepseek-flash' })
  assert.deepEqual(route(coding, 'implementer'), { provider: 'piib-implementer', id: 'deepseek-flash' })
  assert.deepEqual(route(coding, 'verifier'), { provider: 'piib-verifier', id: 'deepseek-v4-pro' })
  assert.doesNotThrow(() => envelope(envelopeArgs(coding)))
})

test('autonomous true is forbidden with warm jobs or connected models', () => {
  assert.ok(validCoding(project()))
  assert.ok(validCoding(project({ warm: true })))
  const cases = [
    ['warm autonomous', autonomous({ warm: true })],
    ['connected with autonomous true', project({ autonomous: true })],
    ['connected warm with autonomous true', project({ warm: true, autonomous: true })],
    ['autonomous flag with connected models', autonomous({ models: { ...connectedModels } })],
    ['autonomous false', autonomous({ autonomous: false })],
    ['connected with autonomous false', project({ autonomous: false })],
    ['autonomous non-boolean', autonomous({ autonomous: 1 })],
    ['autonomous models without flag', project({ models: { ...autonomousModels } })],
  ]
  for (const [name, coding] of cases) assert.equal(validCoding(coding), false, name)
})

test('unauthorized fake autonomous and connected combinations are refused', () => {
  const cases = [
    ['flash verifier', autonomous({ models: {
      main: 'deepseek/deepseek-flash', implementer: 'deepseek/deepseek-flash',
      verifier: 'deepseek/deepseek-flash',
    } })],
    ['pro main and implementer', autonomous({ models: {
      main: 'deepseek/deepseek-v4-pro', implementer: 'deepseek/deepseek-v4-pro',
      verifier: 'deepseek/deepseek-v4-pro',
    } })],
    ['swapped roles', autonomous({ models: {
      main: 'deepseek/deepseek-v4-pro', implementer: 'deepseek/deepseek-flash',
      verifier: 'deepseek/deepseek-flash',
    } })],
    ['third-party autonomous model', autonomous({ models: {
      main: 'deepseek/deepseek-flash', implementer: 'deepseek/deepseek-flash',
      verifier: 'deepseek/deepseek-chat',
    } })],
    ['extra model key', autonomous({ models: { ...autonomousModels, reviewer: 'deepseek/deepseek-flash' } })],
    ['missing implementer', autonomous({ models: {
      main: autonomousModels.main, verifier: autonomousModels.verifier,
    } })],
    ['extra field', autonomous({ focus: ['README.md'] })],
    ['missing warm', (() => {
      const coding = autonomous()
      delete coding.warm
      return coding
    })()],
    ['text autonomous', {
      contract: 'text', models: { ...autonomousModels }, source: digest('old'), file: 'note.txt', autonomous: true,
    }],
    ['retry autonomous', {
      contract: 'retry', models: { ...autonomousModels }, source: digest('old'), file: 'retry.mjs', autonomous: true,
    }],
    ['text warm', {
      contract: 'text', models: { ...connectedModels }, source: digest('old'), file: 'note.txt', warm: false,
    }],
    ['connected unknown model', project({ models: {
      main: allowed[0], implementer: allowed[0], verifier: 'openai-codex/unknown',
    } })],
    ['connected verifier repeats implementer', project({ models: {
      main: allowed[0], implementer: allowed[1], verifier: allowed[1],
    } })],
  ]
  for (const [name, coding] of cases) {
    assert.equal(validCoding(coding), false, name)
    assert.throws(() => envelope(envelopeArgs(coding)), /Invalid managed job/, name)
  }
  // Legacy one-file contracts remain unchanged and cannot opt into autonomous.
  const text = {
    contract: 'text', models: { ...connectedModels }, source: digest('old'), file: 'note.txt',
  }
  const retry = { ...text, contract: 'retry', file: 'retry.mjs' }
  assert.ok(validCoding(text))
  assert.ok(validCoding(retry))
  assert.equal(validCoding({ ...text, autonomous: true }), false)
  assert.equal(validCoding({ ...retry, autonomous: true }), false)
})

test('public inbox rejects model controls on autonomous jobs but allows cancellation', t => {
  const j = inboxJob(t, autonomous())
  const snap = j.snapshot()
  const decisionId = randomUUID()
  const action = { kind: 'model', decisionId, text: '[{"path":"README.md","text":"changed\\n"}]' }

  assert.throws(() => submit(j.dir, j.binding, snap.revision, action), /Invalid control/)
  assert.throws(() => request(j.dir, j.binding.jobId, {
    kind: 'control', binding: j.binding, revision: snap.revision, id: randomUUID(), action,
  }), /Invalid control/)
  assert.deepEqual(readdirSync(join(j.dir, 'inbox')), [])

  const cancelId = submit(j.dir, j.binding, snap.revision, { kind: 'cancel' })
  assert.ok(readdirSync(join(j.dir, 'inbox')).includes(cancelId))
  const entry = j.journal.nextCommand()
  assert.equal(entry.command.kind, 'cancel')
  assert.equal(entry.receipt.kind, 'cancel')
  assert.equal(entry.receipt.status, 'intent')
  assert.equal(j.journal.state.execution, 'stopping')
  j.journal.record('stopped', { execution: 'stopped' })
})

test('controller inbox rejects a forged autonomous model command', t => {
  const j = inboxJob(t, autonomous())
  const snap = j.snapshot()
  const id = randomUUID()
  publish(join(j.dir, 'inbox', id), {
    ...j.binding, id, expectedRevision: snap.revision, kind: 'model',
    decisionId: j.inference.id,
    text: '[{"path":"README.md","text":"changed\\n"}]',
  })
  assert.equal(j.journal.nextCommand(), undefined)
  const receipt = j.journal.state.commands.find(item => item.id === id)
  assert.equal(receipt.kind, 'invalid')
  assert.equal(receipt.status, 'rejected')
  assert.equal(j.journal.state.execution, 'running')
})
