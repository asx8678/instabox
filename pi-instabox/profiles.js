import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { isProxy } from 'node:util/types'
import { digest } from './storage.js'
import { allowed, autonomousModels, roles } from './remote/coding-contract.mjs'
import { projectLimits } from './remote/project.mjs'

const limits = { main: 1, implementer: 1, worker: 0, verifier: 1 }
const pilot = {
  maxChildren: 2, fallback: 'none', verification: 'independent',
  lifetimeMinutes: 120, retrievalMinutes: 30, repairPasses: 0,
}
const fields = [
  'version', 'name', 'revision', 'recipe', 'snapshotId', 'imageDigest', 'roles', 'providerLimits',
  ...Object.keys(pilot),
]

// Accept plain JSON records only. No accessors, inherited fields or hidden overrides.
function exact(record, keys) {
  return record !== null && typeof record === 'object' && !isProxy(record) &&
    Object.getPrototypeOf(record) === Object.prototype && Reflect.ownKeys(record).length === keys.length &&
    keys.every((key) => {
      const field = Object.getOwnPropertyDescriptor(record, key)
      return field?.enumerable && Object.hasOwn(field, 'value')
    })
}

function freeze(record) {
  for (const value of Object.values(record)) if (value && typeof value === 'object') freeze(value)
  return Object.freeze(record)
}

// Public identifiers only. The pilot accepts one provider and one model token,
// not arbitrary model specs, paths, aliases, endpoints or credential references.
const example = /^(?:approved|id|(?:other_)?provider|(?:main|implementer|worker|review|verifier|model)_id)$/i
const placeholder = /(?:^|[-_.])(?:latest|placeholder|todo|tbd|changeme|unknown|default|auto|none)(?:$|[-_.])/i
const credential = /(?:^|[-_.])(?:secret|token|api[-_]?key|password|authorization|bearer|sk-|gh[pousr]_|github_pat_|AKIA)/i
const publicId = (value) => !example.test(value) && !placeholder.test(value) && !credential.test(value)

function profileName(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,23}$/.test(value) || !publicId(value))
    throw Error('Expected a lowercase profile name (1–24 letters, digits or hyphens, starting with a letter).')
}

function providerOf(model) {
  const pair = typeof model === 'string' && model.length <= 193 &&
    /^([a-z][a-z0-9_-]{0,63})\/([a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.\d[a-zA-Z0-9_-]*)*)$/.exec(model)
  if (!pair || pair[2].length > 128 || !publicId(pair[1]) || !publicId(pair[2]) ||
      pair[1] === 'constructor' || pair[1] === 'prototype')
    throw Error('Each enabled role requires an exact public provider/id pair.')
  return pair[1]
}

// Rebuild in canonical field order. Never freeze or retain caller-owned objects.
export function validateProfile(raw) {
  if (!exact(raw, fields)) throw Error('Missing or unexpected profile fields.')
  const { version, name, revision, recipe, snapshotId, imageDigest } = raw
  profileName(name)
  if (version !== 1 || !Number.isSafeInteger(revision) || revision <= 0 || recipe !== 'fabric')
    throw Error('Expected a version 1 Fabric profile with a positive integer revision.')
  if (typeof snapshotId !== 'string' || !/^sn_[a-zA-Z0-9_-]{1,120}$/.test(snapshotId) ||
      !publicId(snapshotId.slice(3)) || typeof imageDigest !== 'string' || !/^[a-f0-9]{64}$/.test(imageDigest))
    throw Error('Pin an exact snapshot ID and lowercase SHA-256 image digest.')
  if (!Object.entries(pilot).every(([key, value]) => Object.is(raw[key], value)))
    throw Error('Unsupported pilot limits, fallback or verification policy.')

  if (!exact(raw.roles, Object.keys(limits))) throw Error('Expected exactly the four pilot roles.')
  const roles = {}, providers = new Set()
  for (const [role, limit] of Object.entries(limits)) {
    const entry = raw.roles[role]
    if (!exact(entry, limit ? ['model', 'limit'] : ['limit']) || !Object.is(entry.limit, limit))
      throw Error('Unsupported role settings. Only Main, implementer and verifier are enabled, one each.')
    if (limit) providers.add(providerOf(entry.model))
    roles[role] = limit ? { model: entry.model, limit } : { limit }
  }
  if ([roles.main.model, roles.implementer.model].includes(roles.verifier.model))
    throw Error('Independent verification requires a distinct model.')

  const names = [...providers].sort(), providerLimits = {}
  if (!exact(raw.providerLimits, names)) throw Error('Specify limits for exactly the selected providers.')
  for (const provider of names) {
    const entry = raw.providerLimits[provider]
    if (!exact(entry, ['totalJobs']) || entry.totalJobs !== null)
      throw Error('Only totalJobs: null (no cumulative plugin quota) is supported.')
    providerLimits[provider] = { totalJobs: null }
  }
  return freeze({ version, name, revision, recipe, snapshotId, imageDigest, roles, providerLimits, ...pilot })
}

// The caller controls the configured home's ancestors. Check home, profiles/ and
// the file itself; don't follow links, block on a FIFO or read unbounded growth.
function readProfile(home, name) {
  if (!isAbsolute(home)) throw Error()
  const dir = join(home, 'profiles'), file = join(dir, name + '.json')
  const paths = [resolve(home), dir, file]
  const before = paths.map((path) => lstatSync(path))
  const [root, profiles, source] = before
  if (before.some((s) => s.uid !== process.geteuid() || (s.mode & 0o022)) ||
      !root.isDirectory() || !profiles.isDirectory() || !source.isFile() || source.nlink !== 1 ||
      !source.size || source.size > 16_384) throw Error()
  const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.size === b.size
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!same(source, fstatSync(fd))) throw Error()
    const bytes = Buffer.alloc(source.size + 1)
    let count = 0
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count)
      if (!n) break
      count += n
    }
    if (count !== source.size || !same(source, fstatSync(fd)) ||
        paths.some((path, i) => !same(before[i], lstatSync(path)))) throw Error()
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count))
  } finally { closeSync(fd) }
}

export function loadProfile(home, name) {
  profileName(name)
  let raw, text
  try {
    text = readProfile(home, name)
    raw = JSON.parse(text, (_, value, context) => {
      // All profile numbers are integers. Reject fractions that round to an
      // allowed value (e.g. 1e-999 silently becomes a zero limit).
      if (typeof value === 'number' && !/^[0-9]+$/.test(context.source)) throw Error()
      return value
    })
  } catch {
    // Never surface native filesystem paths or JSON.parse input excerpts.
    throw Error('Expected safe, owner-controlled UTF-8 profile JSON (at most 16 KiB).')
  }
  const profile = validateProfile(raw)
  if (profile.name !== name) throw Error('Profile name does not match the filename.')
  // No valid key or value contains a colon. Extra separators mean JSON.parse
  // silently dropped duplicate members, even if a key used Unicode escapes.
  if (text.split(':').length !== JSON.stringify(profile).split(':').length)
    throw Error('Duplicate profile fields are not allowed.')
  return profile
}

// Existing manual delete must respect file-based pilot pins too. Do not
// assume an unreadable profile directory means that nothing is pinned.
export function profilePins(home, snapshotId) {
  const dir = join(home, 'profiles')
  let info
  try { info = lstatSync(dir) } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!info.isDirectory()) throw Error('Expected a profile directory.')
  return readdirSync(dir).some((file) => file.endsWith('.json') &&
    loadProfile(home, file.slice(0, -5)).snapshotId === snapshotId)
}

export function previewProfile(profile, evidence = {}) {
  // Trusted caller projections for this scope/worker only, never profile inputs:
  // promoted: {id, recipe, digest} after verified promotion, remoteModels: exact
  // provider/id strings from remote RPC, restrictedModels: exact provider-side
  // allowlist after verified restricted delivery (not merely a host restriction).
  // Omit uncertain facts. Even an empty blocker list is not launch approval.
  const p = validateProfile(profile)
  const models = [...new Set(Object.values(p.roles).filter((r) => r.limit).map((r) => r.model))]
  const fact = (key) => Object.getOwnPropertyDescriptor(evidence ?? {}, key)?.value
  const promoted = fact('promoted'), restricted = fact('restrictedModels')
  const supports = (pairs) => Array.isArray(pairs) && models.every((pair) => pairs.includes(pair))
  const blockers = []
  if (!exact(promoted, ['id', 'recipe', 'digest']) || promoted.id !== p.snapshotId ||
      promoted.recipe !== p.recipe || promoted.digest !== p.imageDigest)
    blockers.push('Promotion of the pinned snapshot and image digest is unconfirmed.')
  if (!supports(fact('remoteModels'))) blockers.push('Remote RPC support for all selected models is unconfirmed.')
  if (!supports(restricted) || restricted.length !== models.length)
    blockers.push('Provider access restricted to exactly the selected models is unconfirmed.')

  return freeze({
    ...p, profileDigest: digest(JSON.stringify(p)), dryRun: true, blockers, modelMatch: 'exact',
    // Distinguish the connected path from the general remote-credential
    // proposal below. Offline model names alone are not evidence of access.
    ...(models.every(m => allowed.includes(m)) && { connectedPilot: {
      command: `/instabox code ${p.name}`, maxModelCalls: 3, maxSourceBytes: projectLimits.fileBytes, maxFiles: projectLimits.files, maxBundleBytes: projectLimits.bundleBytes,
      optionalTests: '--test (Node, strip-only TypeScript, Python unittest)', optionalReuse: '--warm (10m idle, original 2h expiry)',
      hostLoginRequired: true, workerCredentials: false, automaticRouting: false, sessionOptIn: '/instabox route auto ' + p.name,
      pending: 'Host model availability, promoted image, tracked project and explicit confirmation checked at launch. The blockers and routing describe direct worker inference only.',
    } }),
    ...(roles.every(role => p.roles[role].model === autonomousModels[role]) && { autonomousPilot: {
      command: `/instabox code ${p.name} --autonomous`, maxModelCalls: 3, hostLoginRequired: false,
      proxy: 'PIIB_DEEPSEEK', host: 'api.deepseek.com', warm: false, ...projectLimits,
      pending: 'Requires a scoped proxy, current image and separate approval. Metadata is checked at launch; offline preview does not verify access.',
    } }),
    routing: {
      agents: {
        runner: 'pi-durable', transport: 'process', sharedDaemon: { mode: 'off' },
        maxConcurrent: p.maxChildren, maxDepth: 1, recursive: false, childQuestions: 'route',
      },
      approvals: { policyHooks: true }, mesh: { enabled: true },
    },
  })
}
