import { projectPaths, testPaths, testRunner } from './project.mjs'

const fields = ['version', 'runner', 'jobId', 'epoch', 'envelopeDigest', 'candidateDigest',
  'files', 'passed', 'admitted', 'drained']
const facts = ['bound', 'sameTree', 'selected', 'admitted', 'drained', 'passed']
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)

// Strict, side-effect-free acceptance for the final root-issued test receipt.
export function validTestReceipt(receipt, input, binding, candidateDigest) {
  try {
    if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt) ||
        binding === null || typeof binding !== 'object' || Array.isArray(binding)) return false
    const keys = Reflect.ownKeys(receipt)
    if (keys.length !== fields.length || !fields.every(key => Object.hasOwn(receipt, key))) return false
    const coding = input?.coding, tests = coding?.tests
    if (!Array.isArray(tests) || tests.length === 0 || !projectPaths(coding.files, tests)) return false
    const selected = testPaths(coding.files)
    if (!Array.isArray(receipt.files) || receipt.files.length !== selected.length ||
        !selected.every((file, i) => Object.hasOwn(receipt.files, i) && receipt.files[i] === file)) return false
    if (receipt.version !== 1 || receipt.runner !== testRunner(selected)) return false
    if (!uuid(receipt.jobId) || !uuid(receipt.epoch) || !hash(receipt.envelopeDigest) ||
        !hash(receipt.candidateDigest) || !hash(candidateDigest)) return false
    if (!uuid(binding.jobId) || !uuid(binding.epoch) || !hash(binding.envelopeDigest)) return false
    if (receipt.jobId !== binding.jobId || receipt.epoch !== binding.epoch ||
        receipt.envelopeDigest !== binding.envelopeDigest) return false
    if (receipt.candidateDigest !== candidateDigest) return false
    return receipt.passed === true && receipt.admitted === true && receipt.drained === true
  } catch {
    return false
  }
}

export function canPassProject(values) {
  try {
    return facts.every(key => values != null && Object.hasOwn(values, key) && values[key] === true)
  } catch {
    return false
  }
}
