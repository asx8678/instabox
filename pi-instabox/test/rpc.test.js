import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createRpc } from '../remote/rpc.mjs'

const prompt = { type: 'prompt', id: 'p', message: 'first\nsecond ☃' }
const started = { type: 'response', id: 'p', command: 'prompt', success: true, data: { disposition: 'started' } }
const reply = { type: 'extension_ui_response', id: 'd', confirmed: true }
const frame = (record) => JSON.stringify(record) + '\n'

function fixture(t, options = {}, stdin = new PassThrough()) {
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout: new PassThrough(), stderr: new PassThrough(),
  })
  const events = []
  const errors = []
  const rpc = createRpc(child, {
    onEvent: (record) => events.push(record),
    onError: (error) => errors.push(error),
    ...options,
  })
  t.after(() => rpc.close())
  return { rpc, child, events, errors }
}

test('LF framing preserves split UTF-8 and Unicode separators; early events are synchronous', async (t) => {
  const { rpc, child, events, errors } = fixture(t)
  const question = { type: 'extension_ui_request', id: 'd', message: '🍋\u2028a\u2029b\n"' }
  child.stderr.write(frame(question))
  const pending = rpc.request(prompt)
  assert.equal(child.stdin.read().toString(), frame(prompt))
  for (const byte of Buffer.from(JSON.stringify(question) + '\r')) child.stdout.write(Buffer.of(byte))
  assert.deepEqual(events, [])
  child.stdout.write('\n')
  assert.deepEqual(events, [question])
  await rpc.send(reply) // no ack, even while prompt is pending
  assert.equal(child.stdin.read().toString(), frame(reply))
  child.stdout.write(frame(started))
  assert.deepEqual(await pending, started.data)
  assert.equal(child.stderr.readableLength, 0)
  assert.deepEqual(errors, [])
})

test('one chunk can interleave events and out-of-order successes and command rejections', async (t) => {
  const { rpc, child, events, errors } = fixture(t)
  const first = rpc.request(prompt)
  const second = rpc.request({ type: 'prompt', id: 'q' })
  const third = rpc.request({ type: 'abort', id: 'a' })
  const event = { type: 'agent_settled' }
  child.stdout.write([
    { type: 'response', id: 'a', command: 'abort', success: true },
    { type: 'response', id: 'q', command: 'prompt', success: false, error: 'private' },
    event,
    started,
  ].map(frame).join(''))
  assert.deepEqual(events, [event])
  await assert.rejects(second, { message: 'Pi RPC command rejected.' })
  assert.equal(await third, undefined)
  assert.deepEqual(await first, started.data)
  assert.deepEqual(errors, [])
})

test('malformed records and mismatched responses are terminal and never expose raw output', async (t) => {
  for (const bad of [
    'private\n', 'null\n', '[]\n',
    Buffer.concat([Buffer.from('{"type":"'), Buffer.of(255), Buffer.from('"}\n')]),
    frame({ ...started, id: 'other' }),
    frame({ ...started, command: 'other' }),
    frame({ ...started, success: 1 }),
    frame({ ...started, error: 'private' }),
  ]) {
    const { rpc, child, errors, events } = fixture(t)
    const pending = rpc.request(prompt)
    child.stdout.write(bad)
    child.stdout.write(frame(started) + frame({ type: 'agent_settled' }))
    await assert.rejects(pending, /Invalid Pi RPC/)
    await assert.rejects(rpc.send(reply), /closed/)
    assert.equal(errors.length, 1)
    assert.doesNotMatch(errors[0].message, /private/)
    assert.deepEqual(events, [])
  }
})

test('request IDs and byte limits are enforced before dispatch and before receiving LF', async (t) => {
  const { rpc, child, errors } = fixture(t)
  for (const id of [undefined, '', 1]) await assert.rejects(rpc.request({ ...prompt, id }), /ID/)
  const text = '🍋'.repeat(256 * 1024)
  await assert.rejects(rpc.send({ ...reply, value: text }), /large/)
  const pending = rpc.request(prompt)
  await assert.rejects(rpc.request(prompt), /duplicate/)
  assert.equal(child.stdin.read().toString(), frame(prompt))
  child.stdout.write('{"type":"')
  child.stdout.write(text)
  await assert.rejects(pending, /large/)
  assert.equal(errors.length, 1)
})

test('a lost response times out once, without retry or acceptance of a late response', async (t) => {
  const { rpc, child, errors } = fixture(t, { timeoutMs: 10 })
  await assert.rejects(rpc.request(prompt), /timeout/)
  child.stdout.write(frame(started))
  await assert.rejects(rpc.request(prompt), /closed/)
  assert.equal(child.stdin.read().toString(), frame(prompt))
  assert.equal(errors.length, 1)
})

test('EOF, unexpected close and pipe errors reject all work and report only the first failure', async (t) => {
  for (const interrupt of [
    (child) => child.stdout.end(JSON.stringify(started)), // missing LF is not a response
    (child) => child.emit('close', 0),
    ...['stdin', 'stdout', 'stderr'].map((key) => (child) => child[key].emit('error', Error('private'))),
  ]) {
    const { rpc, child, errors } = fixture(t)
    const results = Promise.allSettled([rpc.request(prompt), rpc.request({ type: 'abort', id: 'a' })])
    interrupt(child)
    for (const result of await results) assert.equal(result.status, 'rejected')
    child.emit('error', Error('private'))
    child.emit('close', 1)
    assert.equal(errors.length, 1)
    assert.doesNotMatch(errors[0].message, /private/)
  }
})

test('UI writes wait for backpressure, preserve order and fail closed on write error', async (t) => {
  const writes = []
  const stdin = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, done) { writes.push({ text: chunk.toString(), done }) },
  })
  const { rpc, errors } = fixture(t, {}, stdin)
  const next = { ...reply, id: 'e' }
  let flushed = false
  const first = rpc.send(reply).then(() => { flushed = true })
  const second = rpc.send(next)
  await setImmediate()
  assert.equal(flushed, false)
  assert.equal(stdin.writableLength, Buffer.byteLength(frame(reply)))
  assert.equal(writes[0].text, frame(reply))
  writes[0].done()
  await first
  assert.equal(writes[1].text, frame(next))
  writes[1].done(Error('private'))
  await assert.rejects(second, /Pi RPC/)
  assert.equal(errors.length, 1)
})

test('a stalled write times out without releasing queued work on a late drain', async (t) => {
  const stdin = new PassThrough({ highWaterMark: 1 })
  stdin.cork()
  const { rpc, errors } = fixture(t, { timeoutMs: 10 }, stdin)
  const results = await Promise.allSettled([rpc.send(reply), rpc.request(prompt)])
  for (const result of results) assert.match(result.reason.message, /timeout/)
  stdin.uncork()
  assert.equal(stdin.read().toString(), frame(reply))
  assert.equal(errors.length, 1)
})

test('the shared pending limit bounds stalled writes; intentional close is quiet and final', async (t) => {
  const { rpc, child, errors } = fixture(t, {}, new PassThrough({ highWaterMark: 1 }))
  child.stdin.cork()
  const pending = Promise.allSettled(Array.from({ length: 32 }, () => rpc.send(reply)))
  await assert.rejects(rpc.request(prompt), /pending/)
  rpc.close()
  rpc.close()
  assert.ok(child.stdin.writableEnded)
  for (const result of await pending) assert.equal(result.status, 'rejected')
  child.stdin.emit('error', Error('expected'))
  child.stdout.end()
  child.emit('close', 0)
  await assert.rejects(rpc.send(reply), /closed/)
  assert.deepEqual(errors, [])
})
