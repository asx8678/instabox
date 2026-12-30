// Shared by the host, privileged service and sandbox. No workspace dependencies.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const projectLimits = Object.freeze({ files: 128, fileBytes: 49152, bundleBytes: 131072, tests: 12 })
const { fileBytes: fileLimit, bundleBytes: wireLimit } = projectLimits
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
function check(ok) {
  if (!ok) throw Error('Invalid coding project.')
}

// Keep the workspace exclusions even for callers without the host preflight.
const excluded = /^(?:node_modules|vendor|venv|__pycache__|dist|build|target|coverage|sessions?|mesh|cache|git~1)$/i
const sensitive = /(?:^|[._-])(?:secrets?|credentials?|tokens?|passwords?|api[-_]?key|id_(?:rsa|dsa|ecdsa|ed25519)|service[-_]?account(?:key)?)(?:[._-]|$)/i
const privateFile = /\.(?:pem|key|p12|pfx|jks|tfstate)$|^(?:auth|models|settings)\.json$|\.local(?:\.|$)|^local\.config/i
const directory = /^[A-Za-z0-9][A-Za-z0-9_-]{0,70}$/
const filename = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.(?:[cm]?[jt]sx?|py|rs|go|java|rb|txt|md|json)$/
const initializer = /(?:^|\/)__init__\.py$/
const testFile = /\.test\.[cm]?[jt]s$|(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/

export function testPaths(files) {
  return files.filter(path => testFile.test(path)).sort()
}

export function testRunner(tests) {
  check(Array.isArray(tests) && tests.length > 0 && tests.length <= projectLimits.tests &&
    projectPaths([...tests].sort(), []) && testPaths(tests).length === tests.length)
  const python = tests.filter(path => path.endsWith('.py')).length
  return !python ? 'node-test' : python === tests.length ? 'python-unittest' : 'node-python'
}

export function projectPaths(files, tests) {
  if (!Array.isArray(files) || files.length < 1 || files.length > projectLimits.files ||
      !Array.isArray(tests) || tests.length > projectLimits.tests || tests.length >= files.length) return false
  const names = new Map()
  for (const [i, path] of files.entries()) {
    if (typeof path !== 'string' || path.length > 1024 || (i && files[i - 1] >= path)) return false
    const parts = path.split('/')
    let prefix = ''
    for (const [j, name] of parts.entries()) {
      const leaf = j === parts.length - 1
      if (name.length > 80 || !(leaf ? filename.test(name) || name === '__init__.py' : directory.test(name)) ||
          /^(?:git|deps)$/i.test(name) || excluded.test(name) || sensitive.test(name) || privateFile.test(name)) return false
      prefix += '/' + name
      const key = prefix.toLowerCase()
      if (names.has(key) && names.get(key) !== prefix) return false
      names.set(key, prefix)
    }
  }
  if (!tests.length) return true
  const selected = testPaths(files)
  return selected.length === tests.length && selected.every((path, i) => tests[i] === path)
}

function normalize(rows) {
  check(Array.isArray(rows) && rows.length >= 1 && rows.length <= projectLimits.files)
  const result = Array.from(rows, row => {
    check(row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).length === 2 &&
      Object.hasOwn(row, 'path') && Object.hasOwn(row, 'text'))
    const { path, text } = row
    check(typeof path === 'string' && typeof text === 'string' && Buffer.byteLength(text) <= fileLimit &&
      text.isWellFormed() && (text.trim() || (text === '' && initializer.test(path))) && !text.includes('\0'))
    return { path, text }
  })
  result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  check(projectPaths(result.map(row => row.path), []))
  return result
}

export function encodeProject(rows) {
  const wire = JSON.stringify(normalize(rows))
  check(Buffer.byteLength(wire) <= wireLimit)
  return wire
}

export function decodeProject(wire, files) {
  check(projectPaths(files, []) && typeof wire === 'string' && Buffer.byteLength(wire) <= wireLimit)
  const rows = JSON.parse(wire)
  check(encodeProject(rows) === wire && rows.length === files.length && rows.every((row, i) => row.path === files[i]))
  return rows
}

// Unselected records use the broader workspace grammar (including executable
// files). Check each component so a case alias cannot shadow a selected tree.
function archivePath(path, names) {
  check(typeof path === 'string' && path.isWellFormed() && path === path.normalize() &&
    Buffer.byteLength(path) <= 1024 && !/[\\:\p{C}\p{Zl}\p{Zp}]/u.test(path))
  const parts = path.split('/')
  for (const [i, name] of parts.entries()) {
    check(name && name.trim() === name && !name.endsWith('.') && (!name.startsWith('.') || name === '.gitignore') &&
      !excluded.test(name) && !sensitive.test(name) && !privateFile.test(name))
    const key = name.toUpperCase().toLowerCase().normalize()
    const leaf = i === parts.length - 1
    if (!names.has(key)) names.set(key, { name, children: leaf ? null : new Map() })
    else check(!leaf && names.get(key).children && names.get(key).name === name)
    names = names.get(key).children
  }
}

export function projectManifest(wire, files, baseFiles) {
  const selected = decodeProject(wire, files).map(({ path, text }) => ({
    path, mode: 0o100644, size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'),
  }))
  if (baseFiles === undefined) return selected
  check(Array.isArray(baseFiles) && baseFiles.length >= selected.length && baseFiles.length <= 2000)
  const names = new Map(), result = []
  let index = 0, before = 0, after = 0, previous
  for (const row of baseFiles) {
    check(row && Object.keys(row).join(',') === 'path,mode,size,sha256' && Object.keys(row).length === 4)
    const { path, mode, size, sha256 } = row
    archivePath(path, names)
    const bytes = Buffer.from(path)
    check(!previous || Buffer.compare(previous, bytes) < 0)
    previous = bytes
    check((mode === 0o100644 || mode === 0o100755) && Number.isSafeInteger(size) && size >= 0 &&
      typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256))
    const replacement = selected[index]?.path === path ? selected[index++] : undefined
    if (replacement) check(mode === 0o100644 && size <= fileLimit && (size || initializer.test(path)))
    result.push(replacement ?? row)
    before += size
    after += replacement?.size ?? size
  }
  check(index === selected.length && before <= 33554432 && after <= 33554432)
  return result
}

export function projectReplacement(coding, original, answer) {
  const { files, tests } = coding
  check(projectPaths(files, tests) && typeof answer === 'string' && Buffer.byteLength(answer) <= wireLimit)
  const rows = decodeProject(original, files)
  const changes = normalize(JSON.parse(answer))
  // JSON.parse collapses duplicate members (including escaped spellings). Each
  // two-string row must account for exactly two colons outside JSON strings.
  let members = 0
  for (const [token] of answer.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) if (token === ':') members++
  check(members === 2 * changes.length)
  for (const { path, text } of changes) {
    const row = rows.find(row => row.path === path)
    check(row && (!tests.includes(path) || row.text === text))
    row.text = text
  }
  const wire = encodeProject(rows)
  check(wire !== original)
  return wire
}

const stamp = s => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':')

export function readProject(root, files) {
  check(projectPaths(files, []))
  const base = resolve(root), retained = new Map()
  function retain(path, directory) {
    const s = lstatSync(path, { bigint: true })
    check(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n && !(s.mode & 0o7111n) &&
      (s.size > 0n || initializer.test(path)) && s.size <= fileLimit)
    const before = stamp(s)
    if (retained.has(path)) check(retained.get(path) === before)
    retained.set(path, before)
    return s
  }
  retain(base, true)
  check(realpathSync(base) === base)
  const rows = files.map(path => {
    const parts = path.split('/'), leaf = parts.pop()
    let parent = base
    for (const part of parts) {
      parent = join(parent, part)
      retain(parent, true)
    }
    const file = join(parent, leaf), before = retain(file, false)
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const unchanged = () => stamp(fstatSync(fd, { bigint: true })) === retained.get(file)
      check(unchanged() && realpathSync(file) === file)
      // Read at most one byte beyond the retained size, even if the file grows.
      const bytes = Buffer.alloc(Number(before.size) + 1)
      let size = 0
      while (size < bytes.length) {
        const n = readSync(fd, bytes, size, bytes.length - size, null)
        if (!n) break
        size += n
      }
      check(size === bytes.length - 1 && unchanged())
      return { path, text: utf8.decode(bytes.subarray(0, size)) }
    } finally {
      closeSync(fd)
    }
  })
  for (const [path, before] of retained) check(stamp(lstatSync(path, { bigint: true })) === before)
  return encodeProject(rows)
}
