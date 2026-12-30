import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { projectReadTool, projectWriteTool } from '../remote/coding.mjs'
import { encodeProject, projectLimits } from '../remote/project.mjs'

// Exercise the literal programs after the same nested JSON round trip as
// the chat history. Only the fixed program is code, never the payloads.
function execute(message, id, pi) {
  const { tool_calls: calls } = JSON.parse(JSON.stringify(message))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, id)
  assert.equal(calls[0].function.name, 'fabric_exec')
  const { code, payloads } = JSON.parse(calls[0].function.arguments)
  return runInNewContext(`(async () => {${code}\n})()`, { pi, π: payloads })
}

test('fixed tools page native reads and write 128 exact rows in bounded batches', async () => {
  const files = Array.from({ length: 128 }, (_, i) => `src/f${String(i).padStart(3, '0')}.ts`)
  const before = files.map(path => ({ path, text: 'old\n' }))
  before[0].text = 'x\n'.repeat(4000) + 'last\n'
  before[1].text = 'x\n'.repeat(2000)
  const after = files.map(path => ({ path, text: '  ~0~1~2~~ \\ " π ${throw} ` 🐟\r\n' }))
  after[0].text = '~'.repeat(projectLimits.fileBytes)
  after[1].text = '\\'.repeat(24000)
  after[2].text += '"'.repeat(Math.floor((projectLimits.bundleBytes - Buffer.byteLength(encodeProject(after))) / 2))
  after[2].text += '~'.repeat(projectLimits.bundleBytes - Buffer.byteLength(encodeProject(after)))
  const original = encodeProject(before), candidate = encodeProject(after)
  assert.equal(Buffer.byteLength(candidate), 131072)
  const read = projectReadTool('call_source', original, files)
  const write = projectWriteTool(original, candidate, { files, tests: [] })
  const review = projectReadTool('call_candidate', candidate, files)
  assert.ok(Buffer.byteLength(JSON.stringify({ messages: [read, write] })) < 320 * 1024)
  const pages = new Map(), writes = new Map()
  let active = 0, peak = 0
  async function delay() {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
  }
  const reader = { async read({ path, offset, limit }) {
    await delay()
    assert.equal(limit, 2000)
    pages.set(path, [...(pages.get(path) ?? []), offset])
    return 'display only [Use offset=2001 to continue.]'
  } }
  assert.equal(await execute(read, 'call_source', reader), 'source-confirmed')
  assert.equal(pages.size, files.length)
  assert.deepEqual(pages.get('repo/src/f000.ts'), [1, 2001, 4001])
  assert.deepEqual(pages.get('repo/src/f001.ts'), [1])
  assert.equal(await execute(write, 'call_write', { async write({ path, text }) {
    await delay()
    assert.ok(!writes.has(path))
    writes.set(path, text)
    return { ok: true }
  } }), 'file-written')
  assert.equal(writes.size, files.length)
  for (const row of after) assert.equal(writes.get('repo/' + row.path), row.text)
  pages.clear()
  assert.equal(await execute(review, 'call_candidate', reader), 'source-confirmed')
  assert.equal(pages.size, files.length)
  assert.ok(peak > 1 && peak <= 8)
})

test('no write on ambiguous or locked changes; no success receipt on failed tools', async () => {
  const files = ['a.py', 'test_a.py'], coding = { files, tests: files.slice(1) }
  const wire = (a, b) => encodeProject([{ path: files[0], text: a }, { path: files[1], text: b }])
  const before = wire('old', 'locked')
  for (const answer of [before, wire('new', 'changed'), wire('new', 'locked') + ' ']) {
    assert.throws(() => projectWriteTool(before, answer, coding))
  }
  const write = projectWriteTool(before, wire('new', 'locked'), coding)
  const calls = []
  await assert.rejects(execute(write, 'call_write', { async write({ path }) {
    calls.push(path)
    return { ok: false }
  } }), /Write failed/)
  assert.deepEqual(calls, ['repo/a.py'])
  const read = projectReadTool('call_source', before, files)
  await assert.rejects(execute(read, 'call_source', { async read() { throw Error('denied') } }), /denied/)
})
