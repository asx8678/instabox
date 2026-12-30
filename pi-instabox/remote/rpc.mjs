const maxLine = 1024 * 1024
const maxPending = 32

// The controller owns the child and its lifetime. Viewer changes never touch these pipes.
export function createRpc(child, { onEvent, onError, timeoutMs = 10_000 }) {
  const { stdin, stdout, stderr } = child
  const pending = new Map()
  const writes = []
  const line = Buffer.alloc(maxLine)
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let size = 0
  let blocked
  let stopped = false

  function stop(message) {
    if (stopped) return
    stopped = true
    const error = Error(message ?? 'Pi RPC closed.')
    for (const job of pending.values()) {
      clearTimeout(job.timer)
      job.reject(error)
    }
    pending.clear()
    blocked = null
    writes.length = 0
    if (message) onError(error)
  }

  // A response can race the write callback. Require both, except for unacknowledged UI replies.
  function settle(job) {
    if (stopped || job === blocked || job.line || (job.command && !job.response)) return
    pending.delete(job.key)
    clearTimeout(job.timer)
    if (job.response?.success === false) job.reject(Error('Pi RPC command rejected.'))
    else job.resolve(job.response?.data)
  }

  function flush() {
    while (!blocked && writes.length) {
      const job = writes.shift()
      blocked = job
      job.sent = true
      try {
        const ready = stdin.write(job.line, (err) => {
          if (err) return stop('Pi RPC write failed.')
          job.line = null
          settle(job)
        })
        if (!ready) return // resume only on drain
      } catch {
        return stop('Pi RPC write failed.')
      }
      blocked = null
      settle(job)
    }
  }

  stdin.on('drain', () => {
    if (!blocked) return
    const job = blocked
    blocked = null
    settle(job)
    flush()
  })

  function submit(record, request) {
    return new Promise((resolve, reject) => {
      if (stopped) return reject(Error('Pi RPC closed.'))
      if (pending.size >= maxPending) return reject(Error('Too many pending Pi RPC records.'))
      const { id, type } = record ?? {}
      if (typeof type !== 'string' || !type || Array.isArray(record))
        return reject(Error('Invalid Pi RPC record.'))
      if (request && (typeof id !== 'string' || !id || pending.has(id)))
        return reject(Error('Invalid or duplicate Pi RPC request ID.'))
      const json = JSON.stringify(record)
      if (Buffer.byteLength(json) > maxLine) return reject(Error('Pi RPC record too large.'))
      const key = request ? id : Symbol()
      const timer = setTimeout(() => stop('Pi RPC timeout.'), timeoutMs)
      const job = { key, command: request && type, line: json + '\n', resolve, reject, timer }
      pending.set(key, job)
      writes.push(job)
      flush()
    })
  }

  function receive(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return stop('Invalid Pi RPC record.')
    if (record.type !== 'response') {
      try {
        onEvent(record)
      } catch {
        stop('Pi RPC event handler failed.')
      }
      return
    }
    const job = pending.get(record.id)
    if (
      !job?.sent ||
      job.response ||
      job.command !== record.command ||
      typeof record.success !== 'boolean' ||
      (record.success && 'error' in record)
    ) {
      return stop('Invalid Pi RPC response.')
    }
    job.response = record
    settle(job)
  }

  // Split on LF bytes only, not Unicode separators. A trailing CR is JSON whitespace.
  function read(chunk) {
    if (typeof chunk === 'string') chunk = Buffer.from(chunk)
    let start = 0
    while (!stopped && start < chunk.length) {
      const lf = chunk.indexOf(10, start)
      const end = lf < 0 ? chunk.length : lf
      if (size + end - start > maxLine) return stop('Pi RPC record too large.')
      size += chunk.copy(line, size, start, end)
      if (lf < 0) return
      let record
      try {
        record = JSON.parse(utf8.decode(line.subarray(0, size)))
      } catch {
        return stop('Invalid Pi RPC JSON.')
      }
      size = 0
      start = end + 1
      receive(record)
    }
  }

  for (const stream of [child, stdin, stdout, stderr]) {
    stream.on('error', () => stop('Pi RPC process or pipe error.'))
  }
  child.on('close', () => stop('Pi RPC child closed unexpectedly.'))
  stdin.on('close', () => stop('Pi RPC stdin closed unexpectedly.'))
  stdout.on('close', () => stop('Pi RPC stdout closed unexpectedly.'))
  stdout.on('end', () => stop('Unexpected Pi RPC EOF.'))
  stderr.resume()
  stdout.on('data', read)

  return {
    request: (record) => submit(record, true),
    send: (record) => submit(record, false),
    close() {
      stop()
      if (!stdin.writableEnded && !stdin.destroyed) stdin.end()
    },
  }
}
