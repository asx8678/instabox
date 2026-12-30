// Fixed bootstrap, never interpolated with project data. Consume Node events
// rather than trusting TAP printed by the project. Read a fresh completion
// marker before loading the test so printing a summary and exiting cannot pass.
import { run } from 'node:test'
import { resolve } from 'node:path'
const file = process.argv[2]
const absolute = resolve(file)
const write = process.stdout.write.bind(process.stdout)
let marker = ''
for await (const chunk of process.stdin) marker += chunk
let failed = false, passed = 0, complete = false
for await (const { type, data } of run({ files: [absolute], isolation: 'none' })) {
  if (type === 'test:fail' || data.skip || data.todo) failed = true
  if (type === 'test:pass' &&
      data.name !== file && data.name !== absolute && data.line > 0) passed++
  if (type === 'test:summary' && !data.file) {
    const c = data.counts
    complete = data.success && c.tests > 0 && c.tests === c.passed &&
      !c.skipped && !c.todo && !c.cancelled && !c.failed
  }
}
if (!failed && passed && complete) write(marker)
