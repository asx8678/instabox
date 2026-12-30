// Test-only systemd stand-in. Never evaluate the input or test files here.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const active = new Set()
export async function launchContained({ jobId, epoch, work, testing }) {
  assert.equal(testing, true); assert.equal(basename(work), 'test-work')
  assert.deepEqual(JSON.parse(readFileSync(join(work, 'project-tests.json'))), { files: ['sum.test.mjs'] })
  const key = jobId + epoch
  assert.equal(active.size, 0); active.add(key)
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  const code = Number(readFileSync(join(work, 'repo/src/label.mjs'), 'utf8').includes('fail'))
  return { child, async ready() {
    setImmediate(() => { child.emit('exit', code, null); child.emit('close', code, null) })
  }, stop: async () => true, quiescent: async () => true }
}
export async function releaseContained({ jobId, epoch }) { return active.delete(jobId + epoch) }
