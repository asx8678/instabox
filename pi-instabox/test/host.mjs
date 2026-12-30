// Optional integration check. Run directly with node test/host.mjs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'

const { PI_BIN = 'pi', FABRIC_EXTENSION } = process.env
const skip = !!process.env.NODE_TEST_CONTEXT && !process.env.PI_BIN && !FABRIC_EXTENSION

test('offline Pi RPC loads the package and handles /instabox plan fabric', { skip }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'pi-instabox-host-'))
  try {
    // Do not inherit user sessions, tokens, settings, or provider credentials.
    writeFileSync(join(home, 'instabox'), '#!/bin/sh\ntouch "$HOME/cli-called"\nexit 81\n', { mode: 0o700 })
    const args = ['--mode', 'rpc', '--offline', '--no-session', '--no-approve']
    if (FABRIC_EXTENSION) args.push('-e', resolve(FABRIC_EXTENSION))
    args.push('-e', resolve(import.meta.dirname, '..'))
    const child = spawn(PI_BIN.includes('/') ? resolve(PI_BIN) : PI_BIN, args, {
      cwd: home,
      env: {
        HOME: home,
        TMPDIR: home,
        PI_OFFLINE: '1',
        PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
        PATH: [home, process.env.PATH].join(delimiter),
      },
      timeout: 45_000,
      killSignal: 'SIGKILL',
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000)
    })
    const closed = once(child, 'close')
    const messages = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let registered = false
    let handled = false
    const notifications = []
    try {
      await once(child, 'spawn')
      child.stdin.write('{"type":"get_commands"}\n')
      for await (const line of messages) {
        const event = JSON.parse(line)
        if (event.type === 'extension_ui_request' && event.method === 'notify') {
          assert.notEqual(event.notifyType, 'error', event.message)
          if (registered) notifications.push(event.message)
        }
        if (event.type !== 'response') continue
        assert.equal(event.success, true, event.error)
        if (event.command === 'get_commands') {
          const names = event.data.commands.filter((c) => c.source === 'extension').map((c) => c.name)
          for (const name of FABRIC_EXTENSION ? ['instabox', 'fabric'] : ['instabox']) {
            assert.ok(names.includes(name), `Missing /${name}. ${stderr}`)
          }
          registered = true
          // Only dispatch a known slash command. No model turn or cloud request.
          child.stdin.write('{"type":"prompt","message":"/instabox plan fabric"}\n')
        } else if (event.command === 'prompt') {
          assert.equal(event.data.disposition, 'handled')
          handled = true
          child.stdin.end()
        }
      }
      const [code, signal] = await closed
      assert.equal(code, 0, `Pi exited with ${code ?? signal}. ${stderr}`)
      assert.ok(registered && handled, 'Missing RPC response')
      assert.match(notifications.join('\n'), /fabric/i)
      assert.ok(!existsSync(join(home, 'cli-called')), 'Plan must be local')
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill()
      await closed.catch(() => {})
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
