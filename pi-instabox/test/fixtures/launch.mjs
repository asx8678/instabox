// The provider stand-in invokes this once, independently of the viewer.
import { resolve } from 'node:path'
import { claimJob } from '../../jobs.js'
import { supervise } from '../../remote/guard.mjs'

if (process.argv.length === 2 && process.env.NODE_TEST_CONTEXT) process.exit(0)
const [, , dir, expected] = process.argv
const input = claimJob(dir, expected)
if (input) {
  const { PATH, PI_BIN, PIIB_SCENARIO } = process.env
  const report = await supervise({
    entry: resolve(import.meta.dirname, '../../remote/main.mjs'), args: [], cwd: dir,
    env: { PATH, PI_BIN, PIIB_SCENARIO, PIIB_EXPECTED: expected },
    deadline: input.deadline, reportPath: resolve(dir, 'guard.json'),
    binding: { version: input.version, jobId: input.jobId, attempt: input.attempt, epoch: input.epoch,
      sessionId: input.sessionId, envelopeDigest: expected },
  })
  if (report.state !== 'exited') process.exitCode = 1
}
