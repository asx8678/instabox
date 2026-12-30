import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'

export async function startFixture() {
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    const body = await json(req).catch(() => null)
    if (body?.model !== 'mock' || body.stream !== true) return res.writeHead(400).end()
    requests.push(body)

    const first = requests.length === 1
    const call = {
      index: 0,
      id: 'call_pause',
      type: 'function',
      function: { name: 'fixture_pause', arguments: '{}' },
    }
    const delta = first
      ? { role: 'assistant', tool_calls: [call] }
      : { role: 'assistant', content: 'fixture complete' }
    const chunk = { id: 'fixture-' + requests.length, model: 'mock', object: 'chat.completion.chunk' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: first ? 'tool_calls' : 'stop' },
    ]) {
      res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, ...choice }] }) + '\n\n')
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    requests,
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
