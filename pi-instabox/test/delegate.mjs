// Isolated Pi -> Fabric -> two process-backed Pi workers. No external provider, VM or checkout.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const orders = JSON.stringify([
  { status: 'paid', priceCents: 1599, units: 2 },
  { status: 'void', priceCents: 9999, units: 3 },
  { status: 'paid', priceCents: 345, units: 1 },
])
const source = 'export const shipsFree = cents => cents > 5000\n'
const jobs = {
  billing: { task: 'Read orders.json. Return total paid cents, multiplying units by priceCents. Integer only.',
    file: 'orders.json', input: orders, expected: '3543' },
  shipping: { task: 'Read shipping.mjs. Free shipping begins at exactly 5000 cents. Return the correct comparison operator only.',
    file: 'shipping.mjs', input: source, expected: '>=' },
}
const delegate = `
const results = []
for (const job of ${JSON.stringify(Object.entries(jobs).map(([name, { task }]) => ({ name, task })))}) {
  const child = await agents.run({ ...job, model: 'fixture/' + job.name, modelMatch: 'exact',
    runner: 'pi-durable', transport: 'process', recursive: false, tools: ['read'], readOnly: true, timeoutMs: 45000 })
  if (!child.id || child.status !== 'completed' || child.runner !== 'pi-durable' || child.toolCalls !== 1)
    throw Error('Child did not complete: ' + JSON.stringify([child.status, child.runner, child.toolCalls, child.error]))
  results.push({ id: child.id, value: child.text.trim() })
}
if (results[0].id === results[1].id || !/^[0-9]{1,8}$/.test(results[0].value) || results[1].value !== '>=')
  throw Error('Unexpected child results')
await pi.write({path: 'paid.txt', text: results[0].value + '\\n'})
await pi.edit({path: 'shipping.mjs', old: 'cents > 5000', new: 'cents >= 5000'})
return 'delegated:' + results[0].value + ':inclusive'
`

// Keep the stdin example self-contained. Both tests use the same isolated launcher.
export async function launchFixture({ pi, fabric, server, home, agent, work, jobs, prompt }) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  for (const dir of [agent, work]) mkdirSync(dir, { mode: 0o700 })
  for (const { file, input } of Object.values(jobs)) writeFileSync(join(work, file), input)
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'dummy',
    models: ['main', ...Object.keys(jobs)].map(id => ({ id })),
  } } }))
  writeFileSync(join(agent, 'fabric.json'), JSON.stringify({ agents: {
    runner: 'pi-durable', transport: 'process', sharedDaemon: { mode: 'off' }, recursive: false, maxDepth: 1, maxConcurrent: 2,
  } }))
  const run = promisify(execFile)(resolve(pi), [
    '--offline', '--no-approve', '--no-session', '--no-extensions', '--no-skills', '--no-themes',
    '--no-mcp', '--no-prompt-templates', '--no-context-files', '--model', 'fixture/main', '-e', resolve(fabric),
    '-p', prompt,
  ], { cwd: work, timeout: 110000, killSignal: 'SIGKILL', maxBuffer: 64 << 10, env: {
    PATH: [dirname(process.execPath), dirname(resolve(pi)), '/usr/bin', '/bin'].join(delimiter),
    HOME: home, TMPDIR: home, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agent, PI_FABRIC_MESH_ROOT: join(home, 'mesh'),
  } })
  run.child.stdin.end()
  return run
}

// Only typed answers pass back to Pi. No provider text is executed as a command or program.
export async function exerciseDelegation({ pi, fabric, answer = async name => jobs[name].expected }) {
  const home = mkdtempSync(join(tmpdir(), 'piib-delegate-'))
  const agent = join(home, 'agent'), work = join(home, 'work')
  const turns = { main: 0, billing: 0, shipping: 0 }
  let failure
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/chat/completions')
      let data = ''
      for await (const chunk of req) {
        data += chunk
        assert(data.length <= 2 << 20)
      }
      const { model, messages, stream, tools } = JSON.parse(data)
      assert(Object.hasOwn(turns, model))
      assert.equal(stream, true)
      assert.deepEqual(tools.map(t => t.function.name), ['fabric_exec'])
      const n = ++turns[model], id = 'call_' + model, job = jobs[model]
      assert(n <= 2)
      const results = messages.filter(m => m.role === 'tool')
      assert.equal(results.length, n - 1)
      let delta
      if (n === 1) {
        const code = job ? `return await pi.read(${JSON.stringify(job.file)})` : delegate
        const call = { index: 0, id, type: 'function', function: { name: 'fabric_exec', arguments: JSON.stringify({ code }) } }
        delta = { role: 'assistant', tool_calls: [call] }
      } else {
        assert.equal(results[0].tool_call_id, id)
        const text = results[0].content.trim()
        assert.equal(text, job ? job.input.trim() : 'delegated:3543:inclusive')
        const content = job ? await answer(model, job.task, text) : 'done'
        assert.equal(content, job?.expected ?? 'done')
        delta = { role: 'assistant', content }
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: n === 1 ? 'tool_calls' : 'stop' }]) {
        res.write('data: ' + JSON.stringify({ id: 'local', object: 'chat.completion.chunk', model, choices: [{ index: 0, ...choice }] }) + '\n\n')
      }
      res.end('data: [DONE]\n\n')
    } catch (err) {
      failure ??= err
      res.writeHead(400).end()
    }
  })
  try {
    const run = launchFixture({ pi, fabric, server, home, agent, work, jobs,
      prompt: 'Delegate billing and shipping to two read-only agents. Write the paid total and fix the boundary.' })
    const { stdout } = await run.catch(err => { throw failure ?? err })
    if (failure) throw failure
    assert.equal(stdout.trim(), 'done')
    assert.deepEqual(turns, { main: 2, billing: 2, shipping: 2 })
    assert.equal(readFileSync(join(work, 'orders.json'), 'utf8'), orders)
    const paid = readFileSync(join(work, 'paid.txt'), 'utf8')
    assert.equal(paid, '3543\n')
    const edited = readFileSync(join(work, 'shipping.mjs'), 'utf8')
    assert.equal(edited, source.replace(' > ', ' >= '))
    // Run only the exact bytes just checked, not a second read of a mutable path.
    const { shipsFree } = await import('data:text/javascript,' + encodeURIComponent(edited))
    assert.deepEqual([4999, 5000, 5001].map(shipsFree), [false, true, true])
    return { turns, paidCents: Number(paid), inclusive: shipsFree(5000) }
  } finally {
    server.close()
    server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { PI_BIN: pi, FABRIC_EXTENSION: fabric } = process.env
  assert(pi && fabric, 'Set PI_BIN and FABRIC_EXTENSION to the installed absolute paths')
  console.log(await exerciseDelegation({ pi, fabric }))
}
