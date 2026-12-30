// Protected service only. The managed HTTPS proxy replaces the bearer placeholder.
const endpoint = 'https://api.deepseek.com/chat/completions'
const models = new Map([
  ['deepseek/deepseek-flash', 'deepseek-flash'],
  ['deepseek/deepseek-v4-pro', 'deepseek-v4-pro'],
])
const maxBody = 512 * 1024
const maxTokens = 32768
const check = ok => { if (!ok) throw new Error('Invalid completion') }
const validText = (s, limit) => typeof s === 'string' && s.length <= limit && s.isWellFormed() &&
  s.trim() && !s.includes('\0') && Buffer.byteLength(s) <= limit

async function completion(response, signal) {
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  let done = false
  try {
    signal.throwIfAborted()
    check(response.status === 200 && !response.redirected &&
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json')
    const length = response.headers.get('content-length')
    check(length === null || (/^\d+$/.test(length) && Number(length) <= maxBody))
    // Bound decoded bytes even with compression or no Content-Length.
    const bytes = new Uint8Array(maxBody)
    let size = 0
    for (;;) {
      const part = await reader.read()
      signal.throwIfAborted()
      if (part.done) { done = true; break }
      check(size + part.value.byteLength <= maxBody)
      bytes.set(part.value, size)
      size += part.value.byteLength
    }
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))
    // A repeated (including escaped) key would silently replace a field.
    // Count lexical members independently of JSON.parse's collapsed objects.
    let keys = 0
    const result = JSON.parse(json, (_, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) keys += Object.keys(value).length
      return value
    })
    for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) if (token === ':') keys--
    check(keys === 0)
    return result
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!done) cancel()
    reader.releaseLock()
  }
}

export async function deepseek(request) {
  try {
    const { model, prompt, signal } = request
    const id = models.get(model)
    const token = process.env.PIIB_DEEPSEEK
    check(id && validText(prompt, 384 * 1024) && token && token.length <= 1024 && /^[A-Za-z0-9._~+/-]+=*$/.test(token))
    const deadline = AbortSignal.timeout(60_000)
    const abort = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
    abort.throwIfAborted()
    const body = JSON.stringify({ model: id, messages: [{ role: 'user', content: prompt }],
      stream: false, max_tokens: maxTokens, thinking: { type: 'disabled' } })
    // JSON-escaping two canonical 128 KiB wires can double their size.
    check(Buffer.byteLength(body) <= 768 * 1024)
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: abort,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body,
    })
    const result = await completion(response, abort)
    check(!result.error && result.model === id && Array.isArray(result.choices) && result.choices.length === 1)
    const [{ index, finish_reason, message }] = result.choices
    check(index === 0 && finish_reason === 'stop' && message.role === 'assistant' &&
      message.tool_calls == null && message.function_call == null && message.refusal == null &&
      validText(message.content, 128 * 1024))
    const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = result.usage
    check(Number.isSafeInteger(input) && input > 0 && Number.isSafeInteger(output) && output > 0 &&
      output <= maxTokens && Number.isSafeInteger(total) && total === input + output)
    return { model, text: message.content, usage: { input, output, cost: null } }
  } catch {
    // Never attach upstream messages, transport errors, or caller abort reasons.
    throw new Error('DeepSeek inference failed')
  }
}
