// Host approval uses the same canonical wire and archive overlay as the VM.
import { isDeepStrictEqual } from 'node:util'
import {
  decodeProject, projectLimits, projectManifest as overlay, projectPaths, readProject, testPaths, testRunner,
} from './remote/project.mjs'
import { roles, validCoding } from './remote/coding-contract.mjs'
import { digest } from './storage.js'
import { checkWorkspaceBytes, checkWorkspacePath, limits } from './workspace.js'

export function projectManifest(wire, files, baseFiles) {
  for (const { path, text } of decodeProject(wire, files)) {
    checkWorkspacePath(path)
    checkWorkspaceBytes(Buffer.from(text))
  }
  // The shared overlay also rejects aliases, file/directory collisions, invalid
  // records, noncanonical archive order and oversized pre/post-edit archives.
  return overlay(wire, files, baseFiles)
}

function selection(paths, focus) {
  if (!Array.isArray(focus) || !focus.length || focus.length > projectLimits.files)
    throw Error('Use --focus with existing file paths or directories ending in /.')
  const selected = new Set()
  for (const token of focus) {
    if (typeof token !== 'string') throw Error('Invalid project focus.')
    const directory = token.endsWith('/')
    checkWorkspacePath(directory ? token.slice(0, -1) : token)
    const before = selected.size
    for (const path of paths) {
      if (directory ? !path.startsWith(token) : path !== token) continue
      if (selected.has(path)) throw Error('Duplicate or overlapping project focus.')
      selected.add(path)
    }
    if (selected.size === before) throw Error('Every project focus must match a tracked file.')
  }
  return [...selected].sort()
}

export function projectInput({ input, retained }, models, options = {}) {
  if (!options || Object.getPrototypeOf(options) !== Object.prototype ||
      Reflect.ownKeys(options).some(key => {
        if (key === 'focus') return options.focus !== undefined && !Array.isArray(options.focus)
        return !['test', 'warm', 'autonomous'].includes(key) || typeof options[key] !== 'boolean'
      }) || (options.autonomous && options.warm))
    throw Error('Unsupported project coding options.')
  if (!Array.isArray(input?.files) || !input.files.length || input.files.length > limits.files || !retained)
    throw Error('Expected an existing retained workspace.')
  const paths = Array.from(input.files, ({ path }) => {
    checkWorkspacePath(path)
    return path
  })
  const files = options.focus === undefined ? paths : selection(paths, options.focus)
  const tests = options.test ? testPaths(files) : []
  if (options.test && (!tests.length || tests.length > projectLimits.tests || tests.length >= files.length))
    throw Error(`Use --test with 1 to ${projectLimits.tests} selected Node, TypeScript or Python tests and an editable source file.`)
  if (!projectPaths(files, tests)) throw Error(`Select up to ${projectLimits.files} supported project files with --focus.`)
  const wire = readProject(retained, files)
  const manifest = projectManifest(wire, files, input.files)
  if (!isDeepStrictEqual(input.files, manifest) || digest(JSON.stringify(manifest)) !== input.digest)
    throw Error('Project manifest does not match the approved input.')
  const coding = { contract: 'project', models, source: digest(wire), files, tests, warm: options.warm ?? false }
  if (options.autonomous) coding.autonomous = true
  if (!validCoding(coding)) throw Error('Unsupported project model assignment.')
  coding.models = Object.fromEntries(roles.map(role => [role, models[role]]))
  return coding
}

export function projectNotice(coding) {
  if (!validCoding(coding) || coding.contract !== 'project') throw Error('Expected a project coding authorization.')
  const { models, files, tests, warm, source, autonomous } = coding
  return [
    autonomous
      ? 'Autonomous coding project. Up to 3 billable DeepSeek calls via the provider-managed proxy. Inference and VM charges can continue while this Mac is offline. No raw credentials on the VM.'
      : 'Connected coding project. Up to 3 billable model calls via this Mac’s Pi login; keep Pi connected. No credentials on the VM. Main may ask one separately approved question.',
    `Main: ${models.main} · implementer: ${models.implementer} · independent read-only verifier: ${models.verifier}`,
    'The InstaBox VM receives the full approved workspace. Unlisted files stay unchanged and are not sent to models or the test service.',
    `Models receive the task and only these ${files.length} project files (${source}). The verifier also sees the proposal:`,
    ...files.map(path => `  · ${path}`),
    `Existing UTF-8 files only: ${projectLimits.fileBytes / 1024} KiB each, ${projectLimits.bundleBytes / 1024} KiB encoded including paths. No path or mode changes.`,
    tests.length
      ? `Locked tests (${testRunner(tests)}): ${tests.join(', ')}. Run tests and imports on a private copy of the listed files in a separate isolated Linux service, never on this Mac.`
      : 'Review only. No project code or tests will run.',
    warm
      ? 'Warm reuse: same checkout, profile and release. Fresh files and session per task. Prior job data remains. Idle pause 10m; original 2h expiry. Charges may continue.'
      : 'Fresh worker. No warm reuse.',
    'No automatic merge, fallback, retry, wake or VM deletion.',
  ].join('\n')
}
