import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createProvider } from '../provider.js'

const me = { userId: 42, org: { id: 'org_fixture', name: 'Private' }, login: 'private@example.invalid' }

async function fixture(t, initial = {}) {
  const home = await mkdtemp(join(tmpdir(), 'piib-provider-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const bin = join(home, 'cli.mjs')
  await writeFile(
    bin,
    String.raw`#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const { HOME, INSTABOX_SERVER, REPLY, EXIT } = process.env
appendFileSync(HOME + '/calls', JSON.stringify([INSTABOX_SERVER, ...process.argv.slice(2)]) + '\n')
console.error('private stderr')
console.log(REPLY)
process.exitCode = Number(EXIT || 0)
`,
    { mode: 0o700 }
  )
  const env = { PATH: dirname(process.execPath), HOME: home, TMPDIR: home, REPLY: JSON.stringify(me), ...initial }
  const provider = (extra) => createProvider(bin, { ...env, ...extra })
  return { env, provider, run: createProvider(bin, env), calls: join(home, 'calls') }
}

test('scope binds only stable IDs and explicitly selects one CLI origin', async (t) => {
  const { provider, calls } = await fixture(t)
  const endpoint = 'https://example.invalid'
  const run = provider({
    INSTABOX_API_URL: endpoint + '/',
    REPLY: JSON.stringify({ ...me, orgId: me.org.id, workspaces: [{ id: 'org_other' }] }),
  })
  assert.deepEqual(await run.scope(), { endpoint, account: '42', workspace: 'org_fixture' })
  const defaultScope = await provider().scope()
  assert.equal(defaultScope.endpoint, 'https://api.instabox.sh')
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n').map(JSON.parse), [
    [endpoint, 'whoami', '--json'],
    [defaultScope.endpoint, 'whoami', '--json'],
  ])
})

test('invalid, sensitive and conflicting origins fail before invoking the CLI', async (t) => {
  const { provider, calls } = await fixture(t)
  for (const value of [
    '', 'invalid', 'http://example.invalid', 'https://user:private@example.invalid',
    'https://example.invalid/private', 'https://example.invalid?private', 'https://example.invalid#private',
  ]) {
    await assert.rejects(provider({ INSTABOX_SERVER: value }).scope(), { message: 'Invalid InstaBox server origin.' })
  }
  const run = provider({ INSTABOX_SERVER: 'https://a.invalid', INSTABOX_API_URL: 'https://b.invalid' })
  await assert.rejects(run.scope(), /Conflicting/)
  await assert.rejects(readFile(calls), { code: 'ENOENT' })
})

test('scope rejects unknown users and missing, unsafe or contradictory org IDs', async (t) => {
  const { provider } = await fixture(t)
  for (const change of [
    { userId: undefined }, { userId: 0 }, { userId: -1 }, { userId: '42' }, { userId: 2 ** 53 },
    { org: { name: 'private' }, workspaces: [me.org] }, { org: null, orgId: me.org.id },
    { org: { id: 'ibk_private' } }, { org: { id: 'org_private@example.invalid' } }, { orgId: 'org_other' },
  ]) {
    const run = provider({ REPLY: JSON.stringify({ ...me, ...change }) })
    await assert.rejects(run.scope(), { message: 'Unknown or ambiguous InstaBox account or workspace.' })
  }
})

test('org API keys bind a negative principal without colliding with personal accounts or exposing credentials', async (t) => {
  const { env, run, calls } = await fixture(t, { INSTABOX_API_KEY: 'ibk_dummy' })
  const keyed = { ...me, userId: -42, orgId: me.org.id }
  env.REPLY = JSON.stringify(keyed)
  const first = await run.scope()
  assert.deepEqual(first, { endpoint: 'https://api.instabox.sh', account: 'api-key:-42', workspace: me.org.id })
  assert.doesNotMatch(await readFile(calls, 'utf8'), /ibk_dummy/)
  env.REPLY = JSON.stringify({ ...keyed, login: 'renamed' })
  assert.equal(await run.scope(), first)
  for (const userId of [42, -43]) {
    env.REPLY = JSON.stringify({ ...keyed, userId })
    await assert.rejects(run.scope(), /scope changed/)
  }
  env.REPLY = JSON.stringify({ ...keyed, orgId: 'org_other', org: { id: 'org_other' } })
  await assert.rejects(run.scope(), /scope changed/)
  env.INSTABOX_API_KEY = 'ibk_changed'
  assert.throws(() => run(['ls', '--json']), /authentication changed/)
})

test('negative identities require explicit key auth and matching organization fields', async (t) => {
  const { provider } = await fixture(t)
  const keyed = { ...me, userId: -42, orgId: me.org.id }
  for (const key of [undefined, '', 'not-a-key', 'ibk_']) {
    const run = provider({ INSTABOX_API_KEY: key, REPLY: JSON.stringify(keyed) })
    await assert.rejects(run.scope(), /Unknown or ambiguous/)
  }
  for (const change of [{ orgId: undefined }, { orgId: 'org_other' }, { org: null },
    { userId: 0 }, { userId: '-42' }, { userId: -0.5 }, { userId: -(2 ** 53) }]) {
    const run = provider({ INSTABOX_API_KEY: 'ibk_dummy', REPLY: JSON.stringify({ ...keyed, ...change }) })
    await assert.rejects(run.scope(), /Unknown or ambiguous/)
  }
})

test('scope rechecks whoami and refuses changes of principal, workspace, auth or endpoint', async (t) => {
  const { env, run } = await fixture(t)
  env.INSTABOX_SERVER = 'https://other.invalid'
  await assert.rejects(run.scope(), /authentication changed/)
  delete env.INSTABOX_SERVER
  const initial = await run.scope()
  assert.equal(initial.endpoint, 'https://api.instabox.sh')
  env.REPLY = JSON.stringify({ ...me, login: 'renamed' })
  assert.deepEqual(await run.scope(), initial)
  env.REPLY = JSON.stringify({ ...me, userId: 43 })
  await assert.rejects(run.scope(), /scope changed/)
  env.REPLY = JSON.stringify({ ...me, org: { id: 'org_other' } })
  await assert.rejects(run.scope(), /scope changed/)
  env.INSTABOX_API_KEY = 'ibk_dummy'
  await assert.rejects(run.scope(), /authentication changed/)
  assert.throws(() => run(['ls', '--json']), /authentication changed/)
  delete env.INSTABOX_API_KEY
  env.INSTABOX_SERVER = 'https://other.invalid'
  await assert.rejects(run.scope(), /authentication changed/)
})

test('failed builder exec reports a recognized stage without exposing raw command output', async t => {
  const { env, run } = await fixture(t, { EXIT: '1' })
  const args = ['exec', 'm_dummy', '--stdin', '--json', '--', 'bash', '-se']
  const input = 'set -E\ntrap \'printf "PIIB_STEP_FAILED %s" "$piib_step"\' ERR\n'
  env.REPLY = JSON.stringify({ exitCode: 1, stdout: 'private text', stderr: 'private details\nPIIB_STEP_FAILED gdp-skill\n' })
  await assert.rejects(run(args, { input }), { message: 'InstaBox builder failed at gdp-skill (exit 1).' })
  await assert.rejects(run(args), { message: 'InstaBox exec failed (exit 1).' })
  for (const name of ['secret', 'gdp-skill unexpected', 'gdp-skill/private']) {
    env.REPLY = JSON.stringify({ exitCode: 1, stderr: 'PIIB_STEP_FAILED ' + name })
    await assert.rejects(run(args, { input }), { message: 'InstaBox exec failed (exit 1).' })
  }
})

test('cancelled scope does not spawn, and provider errors never include account or stderr text', async (t) => {
  const { run, env, calls } = await fixture(t)
  await assert.rejects(run.scope({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(readFile(calls), { code: 'ENOENT' })
  env.EXIT = '3'
  env.REPLY = JSON.stringify({ error: { code: 'unauthorized', message: 'private login' } })
  await assert.rejects(run.scope(), { message: 'InstaBox whoami failed (unauthorized).' })
  env.REPLY = JSON.stringify({ exitCode: 42, stdout: 'private data' })
  await assert.rejects(run(['exec', 'm_dummy', '--json']), /Builder has unexpected account files/)
})
