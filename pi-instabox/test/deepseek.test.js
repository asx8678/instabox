import test from 'node:test'
import assert from 'node:assert/strict'
import { deepseek } from '../remote/deepseek.mjs'

const request = { model: 'deepseek/deepseek-flash', prompt: 'private prompt' }
const reply = (model = 'deepseek-flash') => ({
  model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: ' plan ' } }],
  usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
})
const failed = promise => assert.rejects(promise, error => error.message === 'DeepSeek inference failed' && !error.cause)

function fixture(t, respond) {
  const original = process.env
  t.after(() => { process.env = original })
  process.env = { PIIB_DEEPSEEK: 'fixture.placeholder' }
  return t.mock.method(globalThis, 'fetch', respond).mock
}

test('only the fixed endpoint and exact approved model are used once per completion', async t => {
  const mock = fixture(t, async (_, init) => Response.json(reply(JSON.parse(init.body).model)))
  for (const id of ['deepseek-flash', 'deepseek-v4-pro']) {
    const model = 'deepseek/' + id
    assert.deepEqual(await deepseek({ ...request, model }), { model, text: ' plan ', usage: { input: 12, output: 3, cost: null } })
    const [url, init] = mock.calls.at(-1).arguments
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal instanceof AbortSignal)
    assert.equal(init.headers.Authorization, 'Bearer fixture.placeholder')
    assert.deepEqual(JSON.parse(init.body), { model: id, messages: [{ role: 'user', content: request.prompt }],
      stream: false, max_tokens: 32768, thinking: { type: 'disabled' } })
  }
  assert.equal(mock.callCount(), 2)
})

test('invalid binding, cancellation, header or prompt cannot start a request', async t => {
  const mock = fixture(t, async () => { throw Error('unexpected') })
  for (const model of ['deepseek-flash', 'other/deepseek-flash', 'deepseek/deepseek-chat', 'https://example.org']) {
    await failed(deepseek({ ...request, model }))
  }
  for (const prompt of ['', 'a\0b', '\ud800', 'x'.repeat(524289)]) await failed(deepseek({ ...request, prompt }))
  await failed(deepseek({ ...request, signal: AbortSignal.abort('private') }))
  for (const token of [undefined, '', 'bad token', 'bad\r\nHeader: x', 'bad\n', 'π', 'a'.repeat(1025)]) {
    process.env.PIIB_DEEPSEEK = token
    await failed(deepseek(request))
  }
  assert.equal(mock.callCount(), 0)
})

test('malformed, refused, truncated and unmetered replies fail closed without retries', async t => {
  const mutations = [
    r => { r.model = 'deepseek-v4-pro' }, r => { r.choices = [] }, r => r.choices.push(r.choices[0]),
    r => { r.choices[0].finish_reason = 'length' }, r => { r.choices[0].message.tool_calls = [{}] },
    r => { r.choices[0].message.role = 'user' }, r => { r.choices[0].message.content = '  ' },
    r => { r.choices[0].message.content = 'π'.repeat(65537) }, r => { delete r.usage },
    r => { r.usage.prompt_tokens = -1 }, r => { r.usage.completion_tokens = 2.5 }, r => { r.usage.total_tokens++ },
  ]
  let response
  const mock = fixture(t, async () => Response.json(response))
  for (const mutate of mutations) {
    response = reply()
    mutate(response)
    await failed(deepseek(request))
  }
  assert.equal(mock.callCount(), mutations.length)
})

test('transport errors, redirects and byte overflow are sanitized and never retried', async t => {
  const headers = { 'content-type': 'application/json' }
  let cancelled = false
  const cases = [
    () => { throw Error('fixture.placeholder private prompt') },
    () => Response.redirect('https://example.org'),
    () => new Response('private', { status: 429 }),
    () => new Response('{', { headers }),
    () => new Response('{"model":"wrong",' + JSON.stringify(reply()).slice(1), { headers }),
    () => new Response(Uint8Array.of(255), { headers }),
    () => new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(524288)); c.enqueue(Uint8Array.of(1)) },
      cancel() { cancelled = true },
    }), { headers }),
  ]
  let next
  const mock = fixture(t, async () => next())
  for (next of cases) await failed(deepseek(request))
  assert.equal(mock.callCount(), cases.length)
  assert.ok(cancelled)
})

test('caller cancellation interrupts a stalled body and hides its reason', { timeout: 2000 }, async t => {
  const controller = new AbortController()
  let cancelled = false
  const mock = fixture(t, async () => new Response(new ReadableStream({
    start() { setImmediate(() => controller.abort(Error('private'))) },
    cancel() { cancelled = true },
  }), { headers: { 'content-type': 'application/json' } }))
  await failed(deepseek({ ...request, signal: controller.signal }))
  assert.ok(mock.calls[0].arguments[1].signal.aborted && cancelled)
})
