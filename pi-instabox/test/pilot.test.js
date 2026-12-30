import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from '../index.js'
import { manage } from '../manager.js'
import { localReview, retainInput } from '../pilot.js'
import { makePatch } from '../review.js'
import { manifestTree } from '../workspace.js'

test('offline doctor → retained dirty input → candidate → separate local review with conflicts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'piib-offline-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'profiles'))
  copyFileSync(join(import.meta.dirname, 'fixtures/daily.json'), join(home, 'profiles/daily.json'))
  const run = () => assert.fail('No provider in offline preview')
  run.scope = run
  const doctor = await manage(parse('doctor daily'), { home, run })
  assert.equal(doctor.dryRun, true)
  assert.ok(doctor.blockers.length)
  const repo = join(home, 'repo'), dest = join(home, 'input'), output = join(home, 'candidate')
  mkdirSync(repo)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=offline@example.invalid', ...args],
    { cwd: repo, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
  git('init', '-q')
  const source = join(repo, 'source'), index = join(repo, '.git/index')
  writeFileSync(source, 'base')
  git('add', 'source')
  git('commit', '-qm', 'base')
  writeFileSync(source, 'staged')
  git('add', 'source')
  writeFileSync(source, 'unstaged')
  writeFileSync(join(repo, 'data'), Buffer.from([0, 1]))
  const before = readFileSync(index)
  const preview = await retainInput({ home, repo, name: 'daily', dest, untracked: ['data'] })
  assert.deepEqual(preview.profile, doctor)
  cpSync(dest, output, { recursive: true })
  writeFileSync(join(output, 'source'), 'candidate')
  chmodSync(join(output, 'source'), 0o755)
  writeFileSync(join(output, 'data'), Buffer.from([0, 2]))
  writeFileSync(join(output, 'new'), 'new candidate file')
  const artifact = await makePatch(dest, output)
  await assert.rejects(localReview(preview, { ...artifact, inputDigest: 'a'.repeat(64) }), /different input/)
  writeFileSync(source, 'edited while away')
  writeFileSync(join(repo, 'new'), 'unapproved local file')
  const result = await localReview(preview, artifact)
  assert.equal(result.divergence, 'changed')
  assert.deepEqual(result.conflicts, ['new', 'source'])
  assert.deepEqual(result.changed, ['data', 'new', 'source'])
  assert.equal(readFileSync(join(repo, 'new'), 'utf8'), 'unapproved local file')
  assert.deepEqual(await manifestTree(result.path), await manifestTree(output))
  assert.equal(readFileSync(join(dest, 'source'), 'utf8'), 'unstaged')
  assert.equal(readFileSync(source, 'utf8'), 'edited while away')
  assert.deepEqual(readFileSync(index), before)
  assert.deepEqual(readFileSync(join(repo, 'data')), Buffer.from([0, 1]))
  assert.equal(result.verified, undefined)
  rmSync(join(repo, 'data'))
  const unavailable = await localReview(preview, artifact)
  assert.equal(unavailable.divergence, 'unknown')
  assert.equal(unavailable.conflicts, null)
})
