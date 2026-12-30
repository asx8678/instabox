// Optional end-to-end test against Pi + Pi Fabric with a scripted loopback model.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { plan } from '../recipes.js'

const { PI_BIN = 'pi', FABRIC_EXTENSION } = process.env
const code = 'return (await extensions.instabox({action:"plan",target:"fabric"})).details'

test('fabric_exec calls the captured InstaBox tool offline', { skip: !FABRIC_EXTENSION }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'pi-instabox-fabric-'))
  const agent = join(home, '.pi', 'agent')
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    requests.push(JSON.parse(body))
    const first = requests.length === 1
    const call = {
      index: 0,
      id: 'call_plan',
      type: 'function',
      function: { name: 'fabric_exec', arguments: JSON.stringify({ code }) },
    }
    const delta = first ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: 'done' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: first ? 'tool_calls' : 'stop' },
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            model: 'mock',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, ...choice }],
          }) +
          '\n\n'
      )
    }
    res.end('data: [DONE]\n\n')
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    mkdirSync(agent, { recursive: true })
    writeFileSync(join(home, 'instabox'), '#!/bin/sh\ntouch "$HOME/cli-called"\nexit 81\n', { mode: 0o700 })
    writeFileSync(
      join(agent, 'models.json'),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
            api: 'openai-completions',
            apiKey: 'dummy',
            models: [{ id: 'mock' }],
          },
        },
      })
    )
    const run = promisify(execFile)(
      PI_BIN.includes('/') ? resolve(PI_BIN) : PI_BIN,
      [
        '--offline',
        '--no-session',
        '--no-approve',
        '--model',
        'fixture/mock',
        '-e',
        resolve(FABRIC_EXTENSION),
        '-e',
        resolve(import.meta.dirname, '..'),
        '-p',
        'Preview fabric',
      ],
      {
        cwd: home,
        timeout: 45_000,
        killSignal: 'SIGKILL',
        env: {
          PATH: [home, process.env.PATH].join(delimiter),
          HOME: home,
          TMPDIR: home,
          PI_OFFLINE: '1',
          PI_CODING_AGENT_DIR: agent,
        },
      }
    )
    run.child.stdin.end()
    const { stdout, stderr } = await run
    assert.equal(requests.length, 2, stdout + stderr)
    assert.deepEqual(
      requests[0].tools.map((t) => t.function.name),
      ['fabric_exec']
    )
    const result = requests[1].messages.find((m) => m.role === 'tool')
    assert.ok(result, 'Expected a tool result')
    assert.match(result.content, /builderMinutes/)
    assert.match(result.content, /agent-browser/)
    assert.ok(
      result.content.includes(plan(home, 'fabric').digest),
      'Fabric must return the expected build digest'
    )
    assert.ok(!existsSync(join(home, 'cli-called')), 'Plan must be local')
  } finally {
    server.close()
    server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  }
})
