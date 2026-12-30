import { digest } from '../storage.js'
import { roles, route, runId, validCoding, validResponse } from './coding-contract.mjs'
import { decodeProject } from './project.mjs'

function check(ok) { if (!ok) throw Error('Unbound coding evidence.') }
const nonce = s => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s)
export function codingControl(coding, state, record) {
  check(validCoding(coding))
  let index = 0, written, implementation, verdict
  const consumed = new Set()
  function preflight(models, commands) {
    check(Array.isArray(models) && models.length === roles.length && roles.every(role => {
      const expected = route(coding, role)
      return models.some(m => m.provider === expected.provider && m.id === expected.id)
    }))
    const names = commands.map(c => c.name)
    check(names.includes('fabric') && names.includes('skill:fabric-exec') && names.every(name =>
      name === 'fabric' || /^skill:fabric-[a-z-]+$/.test(name)))
  }
  function event(e) {
    if (e.type === 'piib_error') {
      record('workload-error', { failedStep: Number.isInteger(e.step) && e.step >= 0 && e.step <= 8 ? e.step : 0 })
      throw Error('Fabric failed.')
    }
    check(!state.inference && !state.review && state.accepted && state.execution === 'running')
    if (e.type === 'piib_result') {
      check(index === 3 && e.digest === written && e.verdict === verdict && implementation === e.implementation &&
        runId(e.verifier) && e.verifier !== implementation && (coding.contract === 'retry' ?
          typeof e.tests?.passed === 'boolean' && Number.isSafeInteger(e.tests.cases) && e.tests.cases >= 0 : e.tests === null))
      record('reviewed', { review: { implementation, verifier: e.verifier, digest: written, verdict,
        tests: e.tests && { passed: e.tests.passed, cases: e.tests.cases } } })
      return
    }
    const { id, role, model } = e
    check(e.type === 'piib_inference' && index < roles.length && role === roles[index] && nonce(id) && !consumed.has(id) &&
      model === coding.models[role] && e.digest === (index === 2 ? written : coding.source))
    if (index === 2) { check(runId(e.implementation)); implementation = e.implementation }
    consumed.add(id)
    record('request-' + role, { inference: { id, role, model, digest: e.digest, ...(implementation && { implementation }) } })
  }
  async function answer({ command, receipt, update }, rpc) {
    const { decisionId, text } = command, role = roles[index]
    check(command.kind === 'model' && decisionId === state.inference?.id && role === state.inference.role &&
      validResponse(role, text, coding.contract))
    const textDigest = digest(text)
    if (role === 'implementer') {
      if (coding.contract === 'project') decodeProject(text, coding.files)
      check(textDigest !== coding.source)
      written = textDigest
    }
    Object.assign(receipt, { role, decisionId, textDigest })
    if (role === 'verifier') verdict = text
    index++
    update('dispatching', { inference: null })
    await rpc.send({ type: 'piib_response', id: decisionId, text })
    update('delivered')
  }
  return { preflight, event, answer }
}
