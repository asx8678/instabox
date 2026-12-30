import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRpc } from '../remote/rpc.mjs'

// Explicitly opt in with the installed Node entry for the pinned Pi release.
// Test ONLY the workload in a disposable directory; never invoke sudo here.
if (process.env.PIIB_PI_ENTRY) test('isolated runner uses real Pi with one exact session, a harmless decision and only loopback',
  { timeout: 25_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'piib-runtime-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const cwd = join(root, 'work')
    mkdirSync(join(cwd, 'repo'), { recursive: true })
    mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
    for (const name of ['runner', 'pause', 'loopback'])
      copyFileSync(new URL(`../remote/${name}.mjs`, import.meta.url), join(root, `${name}.mjs`))
    symlinkSync(process.env.PIIB_PI_ENTRY, join(root, 'node_modules/.bin/pi'))
    const sessionId = randomUUID()
    writeFileSync(join(cwd, 'session.json'), JSON.stringify({ sessionId }))
    const child = spawn(process.execPath, [join(root, 'runner.mjs')], { cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' } })
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
    const exit = once(child, 'exit')
    const dialog = Promise.withResolvers(), settled = Promise.withResolvers()
    const rpc = createRpc(child, {
      onEvent(event) {
        if (event.type === 'extension_ui_request' && event.method === 'confirm') dialog.resolve(event)
        if (event.type === 'agent_settled') settled.resolve()
      }, onError() { dialog.resolve(null); settled.resolve() },
    })
    const ask = (type, data) => rpc.request({ id: randomUUID(), type, ...data })
    assert.equal((await ask('get_available_models')).models.length, 1)
    await ask('set_model', { provider: 'fixture', modelId: 'mock' })
    assert.equal((await ask('get_commands')).commands.length, 0)
    const state = await ask('get_state')
    assert.equal(state.model.provider, 'fixture')
    assert.equal(state.model.id, 'mock')
    assert.equal(state.sessionId, sessionId)
    assert.equal((await ask('prompt', { message: 'Run the harmless diagnostic.' })).disposition, 'started')
    const decision = await dialog.promise
    assert.equal(decision?.message, 'Continue offline fixture?')
    await rpc.send({ type: 'extension_ui_response', id: decision.id, confirmed: true })
    await settled.promise
    assert.equal(readFileSync(join(cwd, 'repo/instabox-diagnostic.txt'), 'utf8'), 'InstaBox diagnostic approved once.\n')
    rpc.close()
    assert.equal((await exit)[0], 0)
  })
