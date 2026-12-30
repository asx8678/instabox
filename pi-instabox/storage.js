import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const digest = (value) => createHash('sha256').update(value).digest('hex')

// fsync bytes before publishing the filename. A hard link, unlike rename,
// cannot overwrite another submitter's claim or half-publish a command.
export function publish(path, value, replace = false) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true })
  if (replace) renameSync(tmp, path)
  else {
    try { linkSync(tmp, path) } finally { unlinkSync(tmp) }
  }
  const dir = openSync(dirname(path), 'r')
  try { fsyncSync(dir) } finally { closeSync(dir) }
}
