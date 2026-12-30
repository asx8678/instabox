// The private network has no route to any model provider. This adapter asks
// for one typed response per role via the guarded controller. It only emits
// fixed Fabric programs. Model and project bytes are never program source.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { roles, route, runId, validCoding, validResponse } from './coding-contract.mjs'
import { decodeProject, readProject } from './project.mjs'
import { verify } from './retry.mjs'

const check = value => { if (!value) throw Error('Coding workload refused.') }
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const send = event => process.stdout.write(JSON.stringify(event) + '\n')
const read = `const text = await pi.read(π.file)
if (text.trim() !== π.expected.trim()) throw Error('File changed')
return 'source-confirmed'`
const write = `const out = await pi.write({ path: π.file, text: π.content })
if (!out.ok) throw Error('Write failed')
return 'file-written'`
// pi.read is a display API: even an explicit limit can produce a footer.
// Visit every page but never reconstruct source from display text. readTool
// and ask compare the complete native readProject wire before and after.
const readBatch = `const rows = [...JSON.parse(π.pages)]
for (let i = 0; i < rows.length; i += 8) {
  await Promise.all(rows.slice(i, i + 8).map(async row => {
    for (let offset = 1; offset <= row.lines; offset += 2000) {
      const text = await pi.read({ path: 'repo/' + row.path, offset, limit: 2000 })
      if (typeof text !== 'string') throw Error('Read failed')
    }
  }))
}
return 'source-confirmed'`
const writeBatch = String.raw`const wire = π.rows.replaceAll('~2', '\\').replaceAll('~1', '"').replaceAll('~0', '~')
const rows = [...JSON.parse(wire)]
for (let i = 0; i < rows.length; i += 8) {
  await Promise.all(rows.slice(i, i + 8).map(async row => {
    const out = await pi.write({ path: 'repo/' + row.path, text: row.text })
    if (!out.ok) throw Error('Write failed')
  }))
}
return 'file-written'`
const dispatch = `const review = π.role === 'verifier'
const child = await agents.run({ name: π.role, task: π.task, model: π.model, modelMatch: 'exact',
  runner: 'pi-durable', transport: 'process', recursive: false, skills: false,
  ...(review ? { tools: ['read'], readOnly: true } : { tools: ['read', 'write'], writableRoots: ['repo'] }),
  timeoutMs: 300000 })
if (child.status !== 'completed' || child.runner !== 'pi-durable' || child.toolCalls !== (review ? 1 : 2) ||
    child.text.trim() !== π.expected) throw Error('No matching child completion')
return 'receipt:' + child.id`

function tool(id, code, payloads) {
  return { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name: 'fabric_exec', arguments: JSON.stringify({ code, payloads }) } }] }
}
const say = content => ({ role: 'assistant', content })

export function projectReadTool(id, wire, files) {
  const pages = decodeProject(wire, files).map(({ path, text }) => ({
    path, lines: Math.max(1, text.split('\n').length - Number(text.endsWith('\n'))),
  }))
  return tool(id, readBatch, { pages: JSON.stringify(pages) })
}

export function projectWriteTool(before, replacement, { files, tests }) {
  const original = decodeProject(before, files)
  const changes = decodeProject(replacement, files).filter((row, i) => row.text !== original[i].text)
  check(changes.length && changes.every(row => !tests.includes(row.path)))
  // Arguments are JSON strings inside the next loopback chat request. Escape
  // once into a quote/backslash-free alphabet to cap expansion at 2x even
  // through repeated serialization. Only the fixed program decodes the data.
  const rows = JSON.stringify(changes).replaceAll('~', '~0').replaceAll('"', '~1').replaceAll('\\', '~2')
  return tool('call_write', writeBatch, { rows })
}

export async function runCoding({ work, home, agent, sessions, sessionId, coding }) {
  check(validCoding(coding))
  const project = coding.contract === 'project'
  const file = project ? 'repo' : 'repo/' + coding.file, path = join(work, file)
  function source() {
    if (project) return readProject(path, coding.files)
    const s = lstatSync(path)
    check(s.isFile() && s.nlink === 1 && s.size <= 12 * 1024 && realpathSync(path) === path)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
  }
  const before = source()
  check(hash(before) === coding.source)
  function readTool(id, expected) {
    check(source() === expected)
    return project ? projectReadTool(id, expected, coding.files) : tool(id, read, { file, expected })
  }
  let pending, step = 0, implementation, plan, replacement, verdict, failed = false
  const childRoute = role => { const { provider, id } = route(coding, role); return provider + '/' + id }
  function ask(role, body) {
    check(!pending && !failed && source() === body)
    const id = randomUUID(), response = Promise.withResolvers()
    pending = { ...response, role, id }
    send({ type: 'piib_inference', role, id, digest: hash(body), model: coding.models[role],
      ...(role === 'verifier' && { implementation }) })
    return response.promise
  }
  async function turn(role, body) {
    const sequence = ['main', 'implementer', 'implementer', 'implementer', 'main', 'verifier', 'verifier', 'main']
    const n = step++
    check(!failed && role === sequence[n] && body.model === route(coding, role).id && body.stream === true &&
      body.tools?.length === 1 && body.tools[0].function.name === 'fabric_exec')
    const results = body.messages.filter(m => m.role === 'tool'), last = results.at(-1)
    check(results.length === [0, 0, 1, 2, 1, 0, 1, 2][n])
    function result(call) {
      check(last?.tool_call_id === call && typeof last.content === 'string')
      return last.content.trim()
    }
    if (n === 0) {
      plan = await ask('main', before)
      return tool('call_implement', dispatch, { role: 'implementer', task: plan,
        model: childRoute('implementer'), expected: 'written' })
    }
    if (n === 1) return readTool('call_source', before)
    if (n === 2) {
      check(result('call_source') === 'source-confirmed')
      replacement = await ask('implementer', before)
      check(replacement !== before)
      if (project) {
        check(source() === before)
        return projectWriteTool(before, replacement, coding)
      }
      return tool('call_write', write, { file, content: replacement })
    }
    if (n === 3) {
      check(result('call_write') === 'file-written' && source() === replacement)
      return say('written')
    }
    if (n === 5) return readTool('call_candidate', replacement)
    if (n === 6) {
      check(result('call_candidate') === 'source-confirmed')
      verdict = await ask('verifier', replacement)
      return say('reviewed')
    }
    const match = /^receipt:([a-zA-Z0-9_-]+)$/.exec(result(n === 4 ? 'call_implement' : 'call_verify'))
    check(match && runId(match[1]) && source() === replacement)
    if (n === 4) {
      implementation = match[1]
      return tool('call_verify', dispatch, { role: 'verifier', task: 'Independently review the proposed change. Read only.',
        model: childRoute('verifier'), expected: 'reviewed' })
    }
    check(implementation !== match[1] && verdict)
    const tests = coding.contract === 'retry' ? verify(replacement) : null
    send({ type: 'piib_result', implementation, verifier: match[1], digest: hash(replacement), verdict, tests })
    return say('Review complete')
  }
  const server = createServer(async (req, res) => {
    try {
      const role = roles.find(r => req.url === `/${r}/v1/chat/completions`)
      check(role && req.method === 'POST')
      let size = 0
      const parts = []
      for await (const bytes of req) { check((size += bytes.length) <= 512 * 1024); parts.push(bytes) }
      const delta = await turn(role, JSON.parse(Buffer.concat(parts)))
      const id = randomUUID(), model = route(coding, role).id
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }])
        res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, ...choice }] }) + '\n\n')
      res.end('data: [DONE]\n\n')
    } catch {
      failed = true
      send({ type: 'piib_error', step })
      res.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const providers = {}
  for (const role of roles) {
    const { provider, id } = route(coding, role)
    providers[provider] = { baseUrl: `http://127.0.0.1:${server.address().port}/${role}/v1`,
      api: 'openai-completions', apiKey: 'local-only', models: [{ id }] }
  }
  const save = (file, value) => writeFileSync(join(agent, file), JSON.stringify(value), { flag: 'wx', mode: 0o600 })
  save('models.json', { providers })
  save('fabric.json', { agents: { runner: 'pi-durable', transport: 'process', sharedDaemon: { mode: 'off' },
    maxDepth: 1, recursive: false, maxConcurrent: 2 } })
  const bin = join(import.meta.dirname, 'node_modules/.bin'), entry = join(bin, 'pi')
  const fabric = join(import.meta.dirname, 'fabric/node_modules/pi-fabric/dist/extension-bootstrap.js')
  const pi = spawn(process.execPath, [entry, '--offline', '--no-approve', '--mode', 'rpc',
    '--session-dir', sessions, '--session-id', sessionId, '--no-extensions', '--no-skills', '--no-themes',
    '--no-context-files', '--no-prompt-templates', '--no-mcp', '--model', childRoute('main'), '-e', fabric], {
    cwd: work, stdio: ['pipe', 'pipe', 'inherit'], env: { HOME: home, TMPDIR: work, PATH: `${bin}:/usr/bin:/bin`,
      PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agent, PI_FABRIC_PI_BINARY: entry, PI_FABRIC_MESH_ROOT: join(home, 'mesh') },
  })
  // The controller alone can answer a pending request. Never forward a
  // response to Pi as a user prompt or allow Pi to emit an internal event.
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const output = createInterface({ input: pi.stdout, crlfDelay: Infinity })
  input.on('line', line => {
    const event = JSON.parse(line)
    if (event.type !== 'piib_response') return void pi.stdin.write(line + '\n')
    check(pending && event.id === pending.id && validResponse(pending.role, event.text, coding.contract))
    pending.resolve(event.text); pending = undefined
  })
  input.on('close', () => pi.stdin.end())
  output.on('line', line => {
    const event = JSON.parse(line)
    check(!event.type?.startsWith('piib_'))
    send(event)
  })
  const [code] = await once(pi, 'exit')
  input.close(); process.stdin.pause(); server.closeAllConnections(); server.close()
  process.exitCode = code ?? 1
}
