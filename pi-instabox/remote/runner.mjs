// Unprivileged workload entry. This file and its helpers are installed
// read-only in the isolated runtime, NOT in the controller's private tree.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startFixture } from './loopback.mjs'

const work = process.cwd()
const { sessionId, coding } = JSON.parse(readFileSync(join(work, 'session.json')))
if (!/^[a-f0-9-]{36}$/.test(sessionId)) throw Error('Invalid session.')
const home = join(work, 'home'), agent = join(home, 'agent'), sessions = join(work, 'sessions')
for (const dir of [home, agent, sessions]) mkdirSync(dir, { mode: 0o700 })
if (coding) {
  const { runCoding } = await import('./coding.mjs')
  await runCoding({ work, home, agent, sessions, sessionId, coding })
} else await diagnostic()

async function diagnostic() {
  const server = await startFixture()
  try {
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${server.port}/v1`, api: 'openai-completions', apiKey: 'dummy',
      models: [{ id: 'mock' }],
    } } }), { flag: 'wx', mode: 0o600 })
    const pi = spawn(process.execPath, [
      join(import.meta.dirname, 'node_modules/.bin/pi'), '--offline', '--mode', 'rpc',
      '--session-dir', sessions, '--session-id', sessionId, '--no-extensions', '--no-skills', '--no-context-files',
      '--no-prompt-templates', '--no-themes', '--no-builtin-tools', '--no-mcp', '--no-approve', '--model', 'fixture/mock',
      '-e', join(import.meta.dirname, 'pause.mjs'),
    ], {
      cwd: work, stdio: 'inherit',
      env: { HOME: home, TMPDIR: work, PATH: '/usr/bin:/bin', PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agent },
    })
    const [code] = await once(pi, 'exit')
    process.exitCode = code ?? 1
  } finally { await server.close() }
}
