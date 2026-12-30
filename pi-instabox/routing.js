// Pure routing parsing and Pi input classification. No I/O, APIs or mutation.
// routeMode parses the arguments after /instabox route. Active modes are an
// explicit opt-in; local/status never claim ordinary input.

const targetPattern = /^[a-z][a-z0-9-]{0,23}$/
const forbiddenText = /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/
const attachmentMarker = /(?:^|\s)@\S|\[(?:image|attachment)\b|data:image\/|file:\/\/|pi-clipboard-/i

function validFocusPath(path) {
  if (typeof path !== 'string' || !path || path.length > 1024 || !path.isWellFormed() ||
      path.startsWith('/') || path.includes('\\') || /[\x00-\x1f\x7f-\x9f:\s]/u.test(path)) return false
  const directory = path.endsWith('/')
  const body = directory ? path.slice(0, -1) : path
  const parts = body.split('/')
  if (!parts.length) return false
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.trim() !== part || part.endsWith('.')) return false
  }
  return true
}

function parseFocus(value) {
  if (!value) throw Error('Use --focus= with relative file or directory paths.')
  const paths = value.split(',')
  if (paths.some(path => !validFocusPath(path))) throw Error('Unsupported focus path list.')
  if (new Set(paths).size !== paths.length) throw Error('Use each focus path at most once.')
  return paths
}

export function routeMode(args) {
  if (typeof args !== 'string' || !args.trim()) throw Error('Use route local, route status, route auto TARGET or route remote TARGET.')
  const tokens = args.trim().split(/\s+/)
  const [mode, target, ...flags] = tokens
  if (mode === 'local' || mode === 'status') {
    if (target !== undefined) throw Error('Use route local or route status without arguments.')
    return { mode }
  }
  if (mode !== 'auto' && mode !== 'remote') throw Error('Use route local, route status, route auto TARGET or route remote TARGET.')
  if (!target || !targetPattern.test(target)) throw Error('Use an approved profile name as the route target.')
  const result = { mode, target }
  const seen = new Set()
  for (const flag of flags) {
    if (flag === '--test' || flag === '--warm' || flag === '--autonomous') {
      if (seen.has(flag)) throw Error('Use each route flag at most once.')
      seen.add(flag)
      result[flag.slice(2)] = true
      continue
    }
    if (flag.startsWith('--focus=')) {
      if (seen.has('--focus')) throw Error('Use each route flag at most once.')
      seen.add('--focus')
      result.focus = parseFocus(flag.slice('--focus='.length))
      continue
    }
    throw Error('Unsupported route flag or trailing argument.')
  }
  if (result.autonomous === true && result.warm === true)
    throw Error('Autonomous routing does not support --warm.')
  return result
}

function activeConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null
  if (config.mode !== 'auto' && config.mode !== 'remote') return null
  if (typeof config.target !== 'string' || !targetPattern.test(config.target)) return { invalid: true }
  for (const key of ['test', 'warm']) {
    if (Object.hasOwn(config, key) && typeof config[key] !== 'boolean') return { invalid: true }
  }
  if (Object.hasOwn(config, 'autonomous') && config.autonomous !== true) return { invalid: true }
  if (config.autonomous === true && config.warm === true) return { invalid: true }
  if (Object.hasOwn(config, 'focus')) {
    if (!Array.isArray(config.focus) || !config.focus.length ||
        config.focus.some(path => !validFocusPath(path)) ||
        new Set(config.focus).size !== config.focus.length) return { invalid: true }
  }
  return { mode: config.mode }
}

function attached(event) {
  for (const key of ['images', 'attachments']) {
    const value = event[key]
    if (value == null) continue
    if (!Array.isArray(value) || value.length > 0) return true
  }
  return false
}

function commandLike(event) {
  if (event.command != null) return true
  return typeof event.text === 'string' && /^\s*[!/]/.test(event.text)
}

function plainTask(text) {
  if (typeof text !== 'string' || !text.isWellFormed() || !text.trim() ||
      Buffer.byteLength(text) > 16_384 || text.includes('\0') ||
      forbiddenText.test(text) || attachmentMarker.test(text)) return false
  return true
}

const artifact = /\b(?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|rb|md|json|ya?ml|toml|txt|css|html)\b|\b(?:src|tests?|lib|app|docs?|bin|scripts)\//i
const codeSignal = /\b(?:code|coding|codebase|repository|repo|git|commit|branch|merge conflict|pull request|function|class definition|method|module|package|shell script|npm script|unit tests?|test suite|failing tests?|test cases?|bug|stack trace|exception|compile|compiler|lint|refactor|debug|typescript|javascript|python|node(?:\.js)?|npm|regex|regular expression|api endpoint|database schema|sql query|html|css|readme)\b/i
const action = /\b(?:fix|repair|implement|add|create|write|update|change|modify|edit|refactor|rename|move|remove|delete|replace|migrate|improve|optimize|debug|test|run|build|compile|lint|format|correct|ensure|extend|support|handle|investigate|review|read|inspect|check)\b/gi
const question = /^\s*(?:what|why|how|when|where|who|which|is|are|was|were|do|does|did|should|would|explain|describe|tell me|summari[sz]e)\b/i

function autoRemote(text) {
  if (question.test(text) || /\?\s*$/.test(text)) return false
  const hasArtifact = artifact.test(text)
  const hasCode = hasArtifact || codeSignal.test(text)
  if (!hasCode) return false
  const actions = [...text.matchAll(action)].length
  return actions > 0
}

export function routeDecision(config, event) {
  // Non-interactive origins and Pi commands always remain local, even before
  // examining or trusting the configured route.
  if (event && typeof event === 'object' && !Array.isArray(event)) {
    if (event.source !== undefined && event.source !== 'interactive') return 'local'
    if (commandLike(event)) return 'local'
  }
  const route = activeConfig(config)
  if (!route) return 'local'
  if (route.invalid) return 'reject'
  if (!event || typeof event !== 'object' || Array.isArray(event)) return 'reject'
  if (event.source !== undefined && event.source !== 'interactive') return 'local'
  if (attached(event) || !plainTask(event.text)) return 'reject'
  if (route.mode === 'remote') return 'remote'
  return autoRemote(event.text) ? 'remote' : 'local'
}
