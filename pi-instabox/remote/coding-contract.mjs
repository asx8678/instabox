// Public, non-secret role bindings shared by the controller and the sandbox.
import { projectPaths } from './project.mjs'

export const roles = Object.freeze(['main', 'implementer', 'verifier'])
export const allowed = Object.freeze(['openai-codex/gpt-6.3-astra', 'openai-codex/gpt-6.2-astra',
  'openai-codex/gpt-6.2-sol', 'openai-codex/gpt-6-sol'])
export const autonomousModels = Object.freeze({
  main: 'deepseek/deepseek-flash',
  implementer: 'deepseek/deepseek-flash',
  verifier: 'deepseek/deepseek-v4-pro',
})
export const runId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,96}$/.test(value)
export function validCoding(c) {
  const project = c?.contract === 'project'
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false
  const autonomous = project && Object.hasOwn(c, 'autonomous')
  if (autonomous && c.autonomous !== true) return false
  const keys = project
    ? ['contract', 'models', 'source', 'files', 'tests', 'warm', ...(autonomous ? ['autonomous'] : [])]
    : ['contract', 'models', 'source', 'file']
  if (Object.keys(c).length !== keys.length || !keys.every(key => Object.hasOwn(c, key)) ||
      typeof c.source !== 'string' || !/^[a-f0-9]{64}$/.test(c.source) ||
      !c.models || typeof c.models !== 'object' || Array.isArray(c.models) ||
      Object.keys(c.models).length !== roles.length ||
      !roles.every(role => Object.hasOwn(c.models, role))) return false
  if (autonomous) {
    if (!roles.every(role => c.models[role] === autonomousModels[role])) return false
  } else if (!roles.every(role => allowed.includes(c.models[role])) ||
      [c.models.main, c.models.implementer].includes(c.models.verifier)) return false
  if (project) return typeof c.warm === 'boolean' && !(autonomous && c.warm) && projectPaths(c.files, c.tests)
  return typeof c.file === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,70}\.(?:[cm]?[jt]sx?|py|rs|go|java|rb|txt|md)$/.test(c.file) &&
    (c.contract === 'text' || (c.contract === 'retry' && c.file === 'retry.mjs'))
}
// These internal routes do not register or impersonate a real external login.
export const route = (c, role) => ({ provider: 'piib-' + role, id: c.models[role].split('/')[1] })
export function validResponse(role, text, contract) {
  if (typeof text !== 'string' || !text.isWellFormed() || !text.trim() || text.includes('\0')) return false
  if (role === 'verifier') return text === 'APPROVE' || text === 'REJECT'
  if (role === 'main') return Buffer.byteLength(text) <= 2048
  return role === 'implementer' && Buffer.byteLength(text) <= (contract === 'project' ? 128 * 1024 : 12 * 1024)
}
