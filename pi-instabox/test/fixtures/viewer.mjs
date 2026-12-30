// One fresh process per attach. No Pi executable, provider or launch code.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { json } from 'node:stream/consumers'
import { submit, viewJob } from '../../jobs.js'
import { digest, publish } from '../../storage.js'

if (process.argv.length === 2 && process.env.NODE_TEST_CONTEXT) process.exit(0)
const [, , dir, pointer] = process.argv
const { binding, after, accepted, pending } = JSON.parse(readFileSync(pointer))
const snapshot = viewJob(dir, binding, after)
const receipt = snapshot.accepted
if ((receipt && (receipt.disposition !== 'started' || receipt.rpcId !== snapshot.rpcId ||
  receipt.sessionId !== binding.sessionId || receipt.attempt !== binding.attempt || receipt.epoch !== binding.epoch)) ||
  (accepted && JSON.stringify(accepted) !== JSON.stringify(receipt))) throw Error('Acceptance mismatch.')
const cursor = { binding, accepted: receipt, after, pending }
if (!accepted && receipt) publish(pointer, cursor, true)
const action = await json(process.stdin)
let commandId = pending?.id
if (action) {
  if (!receipt) throw Error('No accepted session.')
  const hash = digest(JSON.stringify(action))
  if (pending) {
    // A previous viewer died before displaying its result. Observe by ID only;
    // absence from the journal is not permission to resend.
    if (pending.hash !== hash) throw Error('Reconcile previous command first.')
  } else {
    commandId = randomUUID()
    cursor.pending = { id: commandId, expectedRevision: snapshot.revision, hash }
    publish(pointer, cursor, true)
    submit(dir, binding, snapshot.revision, action, commandId)
    if (process.env.PIIB_VIEWER_CRASH === '1') process.exit(17)
    cursor.pending = undefined
  }
}
if (pending && snapshot.commands.some((command) => command.id === pending.id)) cursor.pending = undefined
await new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ viewer: process.pid, snapshot, commandId }) + '\n',
    (err) => err ? reject(err) : resolve())
})
// Losing a viewer during output must not advance its saved cursor.
publish(pointer, { ...cursor, after: snapshot.revision }, true)
