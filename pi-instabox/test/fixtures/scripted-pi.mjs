// Offline Pi 1.12 RPC subset. Run only in a disposable test cwd: rpc.log contains raw input.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

// Bare node --test also discovers files under test/fixtures/.
if (process.argv.length === 2 && process.env.NODE_TEST_CONTEXT) process.exit(0)

const string = { type: 'string' }
const { values } = parseArgs({
  options: { mode: string, 'session-dir': string, 'session-id': string },
  strict: false,
})
const { mode, 'session-dir': dir, 'session-id': id } = values
if (mode !== 'rpc' || !dir || !id || !/^[\w.-]+$/.test(id)) throw new Error('Expected RPC session arguments')
const scenario = process.env.PIIB_SCENARIO || 'normal'
if (!['normal', 'handled', 'queued', 'lost', 'wrong-session', 'early', 'aborted', 'undelivered', 'late-echo',
  'stale-stop', 'stall-clear', 'stall-abort', 'linger', 'delay-state', 'idle-file', 'idle-model', 'idle-queue',
  'idle-stream', 'idle-event', 'next-session', 'next-queued', 'next-handled', 'next-lost', 'next-wrong-echo',
  'next-aborted', 'next-no-echo', 'next-busy', 'next-held', 'next-delay'].includes(scenario)) {
  throw new Error('Unknown PIIB_SCENARIO')
}

const model = { provider: 'fixture', id: 'mock' }
const sessionId = scenario === 'wrong-session' ? 'wrong-' + id : id
const sessionFile = join(dir, 'fixture_' + sessionId + '.jsonl')
const queued = []
let messageCount = 0
let waiting = false
let prompted = false, initial, checkedIdle = false, continued = false

const send = (event) => process.stdout.write(JSON.stringify(event) + '\n')
function message(role, text, extra) {
  messageCount++
  send({ type: 'message_end', message: { role, content: [{ type: 'text', text }], ...extra } })
}

const decision = {
  type: 'extension_ui_request', id: 'decision-1', method: 'confirm',
  title: 'InstaBox fixture', message: 'Continue offline fixture?',
}

function receive(cmd) {
  const response = { type: 'response', id: cmd.id, command: cmd.type }
  const ok = (data) => send({ ...response, success: true, data })
  switch (cmd.type) {
    case 'get_state': {
      const idle = prompted && !waiting && !continued
      const beforeNext = idle && checkedIdle
      if (idle) checkedIdle = true
      if (beforeNext && scenario === 'idle-event') send({ type: 'agent_settled', aborted: false })
      const reply = () => ok({
        model: beforeNext && scenario === 'idle-model' ? { ...model, id: 'other' } : model,
        sessionId: continued && scenario === 'next-session' ? 'other' : sessionId,
        sessionFile: beforeNext && scenario === 'idle-file' ? join(dir, 'other.jsonl') : sessionFile,
        messageCount, pendingMessageCount: beforeNext && scenario === 'idle-queue' ? 1 : queued.length,
        isStreaming: waiting || (beforeNext && scenario === 'idle-stream') || (continued && scenario === 'next-busy'),
        isCompacting: false, autoCompactionEnabled: false,
        thinkingLevel: 'off', steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time',
      })
      if ((prompted && scenario === 'delay-state') || (continued && scenario === 'next-delay')) return setTimeout(reply, 1000)
      return reply()
    }
    case 'get_available_models':
      return ok({ models: [model] })
    case 'set_model':
      if (cmd.provider !== model.provider || cmd.modelId !== model.id) break
      return ok(model)
    case 'get_commands':
      return ok({ commands: [] })
    case 'prompt':
      if (waiting || typeof cmd.message !== 'string') break
      if (prompted) {
        continued = true
        if (scenario === 'next-queued' || scenario === 'next-handled') return ok({ disposition: scenario.slice(5) })
        // A full turn can beat both the prompt response and the session recheck.
        if (scenario !== 'next-no-echo') message('user', scenario === 'next-wrong-echo' ? initial : cmd.message)
        if (scenario === 'next-held') waiting = true
        else {
          message('assistant', 'fixture complete', { stopReason: 'stop', provider: model.provider, model: model.id })
          send({ type: 'agent_settled', aborted: scenario === 'next-aborted' })
        }
        if (scenario === 'next-lost') return
        return ok({ disposition: 'started' })
      }
      prompted = true
      if (scenario === 'queued') queued.push(cmd.message)
      if (scenario === 'handled' || scenario === 'queued') return ok({ disposition: scenario })
      waiting = true
      if (scenario === 'early') send(decision)
      if (scenario !== 'lost') ok({ disposition: 'started' })
      initial = cmd.message
      if (scenario !== 'late-echo') message('user', cmd.message)
      if (scenario !== 'early') send(decision)
      return
    case 'steer':
      if (!waiting || typeof cmd.message !== 'string') break
      queued.push(cmd.message)
      return ok({ disposition: 'queued' })
    case 'clear_queue':
      if (scenario === 'stall-clear') return
      return ok({ steering: queued.splice(0), followUp: [] })
    case 'abort':
      if (queued.length) appendFileSync('rpc.log', JSON.stringify({ type: 'continued' }) + '\n')
      if (scenario === 'stall-abort') return
      if (scenario === 'linger') setTimeout(() => {}, 10_000) // even after stdin closes
      ok()
      return send({ type: 'agent_settled', aborted: true })
    case 'extension_ui_response':
      if (!waiting || cmd.id !== decision.id) return
      waiting = false
      send({
        type: 'extension_ui_request', id: 'notify-1', method: 'notify', notifyType: 'info',
        message: cmd.confirmed === true && !cmd.cancelled ? 'piib:confirmed' : 'piib:denied',
      })
      const stop = () => message('assistant', 'fixture complete', { stopReason: 'stop', provider: model.provider, model: model.id })
      if (scenario === 'stale-stop') stop()
      if (scenario === 'late-echo') message('user', initial)
      else if (scenario !== 'undelivered') for (const text of queued) message('user', text)
      queued.length = 0
      if (scenario !== 'stale-stop') stop()
      return send({ type: 'agent_settled', aborted: scenario === 'aborted' })
  }
  send({ ...response, success: false, error: 'Unexpected fixture command' })
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  appendFileSync('rpc.log', line + '\n', { mode: 0o600 })
  receive(JSON.parse(line))
}
