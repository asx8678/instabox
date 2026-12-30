// Two real Pi children, reversed completion, fragmented streams. No cloud account required.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { launchFixture } from './delegate.mjs'

const jobs = {
  stock: { task: 'Read stock.csv. Sum onHand minus reserved across both rows. Return only an integer.',
    file: 'stock.csv', input: 'item,onHand,reserved\ncafé,19,4\ntea,8,6\n', expected: '17' },
  triage: { task: 'Read tickets.csv. Return only the city of the open ticket with the smallest priority number.',
    file: 'tickets.csv', input: 'city,priority,status\nOslo,1,closed\n東京,2,open\nLima,4,open\n', expected: '東京' },
}
const spawn = `
const [a, b] = ${JSON.stringify(Object.entries(jobs).map(([name, { task }]) => ({ name, task, model: 'fixture/' + name })))}
const opts = { runner: 'pi-durable' as const, modelMatch: 'exact' as const, transport: 'process' as const,
  tools: ['read'], readOnly: true, recursive: false, timeoutMs: 75000 }
const first = await agents.spawn({ ...a, ...opts })
const second = await agents.spawn({ ...b, ...opts })
if (!first.id || !second.id || first.id === second.id) throw Error('Invalid child handles')
const pending = await agents.wait({ id: first.id, timeoutMs: 1 })
if (!pending.timedOut) throw Error('First wait should time out, not stop the child')
const result = await agents.wait({ id: second.id })
if (result.id !== second.id || result.runner !== 'pi-durable' || result.status !== 'completed' || result.toolCalls !== 1)
  throw Error('Triage child did not complete')
return 'city=' + result.text.trim() + ';pending=' + first.id
`
const resume = `
const result = await agents.wait({ id: π.pending })
if (result.id !== π.pending || result.runner !== 'pi-durable' || result.status !== 'completed' || result.toolCalls !== 1)
  throw Error('Stock child did not complete')
return 'available=' + result.text.trim()
`

// Split function arguments across deltas and UTF-8 characters across writes.
async function respond(res, model, id, reply) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const deltas = []
  if (typeof reply === 'string') {
    const [first, ...rest] = Array.from(reply)
    deltas.push({ role: 'assistant', content: first }, { content: rest.join('') })
  } else {
    const args = JSON.stringify(reply), half = Math.floor(args.length / 2)
    deltas.push({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
      function: { name: 'fabric_exec', arguments: args.slice(0, half) } }] },
      { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] })
  }
  for (const delta of [...deltas, null]) {
    const finish_reason = delta ? null : typeof reply === 'string' ? 'stop' : 'tool_calls'
    const bytes = Buffer.from('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model,
      choices: [{ index: 0, delta: delta ?? {}, finish_reason }] }) + '\n\n')
    const split = bytes.findIndex(byte => byte >= 128) + 1 || 7
    res.write(bytes.subarray(0, split))
    await setImmediate()
    res.write(bytes.subarray(split))
  }
  res.end('data: [DONE]\n\n')
}

export async function exerciseCommunication({ pi, fabric, answer = async name => jobs[name].expected }) {
  const home = mkdtempSync(join(tmpdir(), 'piib-communication-'))
  const turns = { main: 0, stock: 0, triage: 0 }, trace = []
  const stockRead = Promise.withResolvers(), triageJoined = Promise.withResolvers()
  let failure
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/chat/completions')
      const buffers = []
      let length = 0
      for await (const buf of req) { length += buf.length; assert(length < 2 << 20); buffers.push(buf) }
      const { model, messages, stream, tools } = JSON.parse(Buffer.concat(buffers).toString('utf8'))
      assert(Object.hasOwn(turns, model) && stream === true)
      assert.deepEqual(tools.map(t => t.function.name), ['fabric_exec'])
      const n = ++turns[model], job = jobs[model], results = messages.filter(m => m.role === 'tool')
      assert(n <= (job ? 2 : 3))
      assert.deepEqual(results.map(r => r.tool_call_id), Array.from({ length: n - 1 }, (_, i) => model + '_' + (i + 1)))
      const text = results.at(-1)?.content.trim()
      let reply
      if (n === 1) {
        if (job) assert(JSON.stringify(messages.filter(m => m.role === 'user')).includes(job.task))
        trace.push(model + ':start')
        reply = { code: job ? `return await pi.read(${JSON.stringify(job.file)})` : spawn }
      } else if (job) {
        assert.equal(text, job.input.trim())
        trace.push(model + ':read')
        if (model === 'stock') {
          stockRead.resolve()
          await triageJoined.promise
        } else await stockRead.promise
        if (failure) throw failure
        reply = await answer(model, job.task, text)
        assert.equal(reply, job.expected)
        trace.push(model + ':reply')
      } else if (n === 2) {
        const match = /^city=東京;pending=([a-zA-Z0-9_-]{1,128})$/.exec(text)
        assert(match, text)
        trace.push('main:triage-joined')
        triageJoined.resolve()
        reply = { code: resume, payloads: { pending: match[1] } }
      } else {
        assert.equal(text, 'available=17')
        trace.push('main:stock-joined')
        reply = '東京/17'
      }
      await respond(res, model, model + '_' + n, reply)
    } catch (err) {
      failure ??= err
      stockRead.resolve(); triageJoined.resolve()
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  try {
    const run = launchFixture({ pi, fabric, home, server, jobs, agent: join(home, 'agent'), work: join(home, 'work'),
      prompt: 'Ask stock and triage in parallel, then join triage before stock. Return city/count.' })
    const { stdout } = await run.catch(err => { throw failure ?? err })
    if (failure) throw failure
    assert.equal(stdout.trim(), '東京/17')
    assert.deepEqual(turns, { main: 3, stock: 2, triage: 2 })
    assert.deepEqual(trace.slice(-4), ['triage:reply', 'main:triage-joined', 'stock:reply', 'main:stock-joined'])
    return { turns, trace, response: stdout.trim() }
  } finally {
    failure ??= Error('Fixture closed')
    stockRead.resolve(); triageJoined.resolve()
    server.close(); server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { PI_BIN: pi, FABRIC_EXTENSION: fabric } = process.env
  assert(pi && fabric, 'Set PI_BIN and FABRIC_EXTENSION to the installed absolute paths')
  console.log(await exerciseCommunication({ pi, fabric }))
}
