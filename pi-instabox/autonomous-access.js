// InstaBox OpenAPI: SecretList, MachineSecrets, SecretProxyStatus and
// SecretGuestStatus. No CLI response, placeholder or key is stored here.
import { digest } from './storage.js'

const name = 'PIIB_DEEPSEEK', host = 'api.deepseek.com'
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const only = (row, keys) => record(row) && Object.keys(row).every(key => keys.includes(key))
const single = values => Array.isArray(values) && values.length === 1
const selected = values => single(values) && values[0] === name
const empty = values => Array.isArray(values) && values.length === 0
const optional = (row, key, check) => !Object.hasOwn(row, key) || check(row[key])
const positive = n => Number.isSafeInteger(n) && n > 0
const proxy = row => record(row) && row.name === name && row.delivery === 'proxy' && id(row.id) && positive(row.version)
const applied = row => row.state === 'applied' && positive(row.revision) && row.revision === row.appliedRevision
const time = s => typeof s === 'string' && Number.isFinite(Date.parse(s))

function identity(item, org) {
  if (!only(item, ['id', 'orgId', 'name', 'delivery', 'hosts', 'version', 'size', 'createdAt', 'updatedAt']) ||
      !proxy(item) || item.orgId !== org || !single(item.hosts) || item.hosts[0] !== host ||
      !positive(item.size) || !time(item.createdAt) || !time(item.updatedAt)) return
  return digest(JSON.stringify([org, item.id, item.version, name, host]))
}

export async function preflightAutonomous(cli, scope) {
  try {
    const org = scope.workspace
    if (id(org)) {
      const list = await cli(['secrets', 'ls', '--org', org, '--json'])
      if (only(list, ['items']) && Array.isArray(list.items) && list.items.every(row => record(row) && id(row.name))) {
        // Other org metadata does not grant access. --secrets selects exactly
        // this stable identity; the live selection below must be a singleton.
        const matches = list.items.filter(row => row.name === name)
        const pin = single(matches) && identity(matches[0], org)
        if (pin) return pin
      }
    }
  } catch { /* Provider diagnostics must never reach a prompt or journal. */ }
  throw Error('Cannot verify autonomous access. Ask a workspace admin to configure PIIB_DEEPSEEK as a proxy restricted to api.deepseek.com. No direct delivery or fallback.')
}

export async function autonomousDelivery(cli, scope, vm, expected) {
  try {
    const org = scope.workspace, policy = vm.networkPolicy
    if (!id(vm.id) || vm.orgId !== org || vm.vault !== false || 'error' in vm ||
        !only(policy, ['outbound', 'allowDomains', 'allowCidrs']) || policy.outbound !== 'restricted' ||
        !single(policy.allowDomains) || policy.allowDomains[0] !== host || !optional(policy, 'allowCidrs', empty)) return false
    const selections = ['secrets', 'secretNames'], direct = ['envSecrets', 'directSecrets', 'directSecretRefs', 'envNames']
    if (!selections.every(k => optional(vm, k, selected)) || !direct.every(k => optional(vm, k, empty)) ||
        Object.keys(vm).some(k => /secret|vault|proxy|credential|^env$|^environment$|^value$/i.test(k) &&
          ![...selections, ...direct, 'vault'].includes(k))) return false
    const pin = await preflightAutonomous(cli, scope)
    if (pin !== expected) return false
    // The show endpoint is scoped by this machine ID, not a response ID.
    const delivery = await cli(['secrets', 'show', vm.id, '--json'])
    if (!only(delivery, ['secrets', 'envSecrets', 'directSecrets', 'items', 'version', 'proxy', 'guest', 'usage']) ||
        !positive(delivery.version) || !selected(delivery.secrets) || !empty(delivery.envSecrets) || !empty(delivery.directSecrets) ||
        !single(delivery.items) || identity(delivery.items[0], org) !== pin) return false
    const { proxy: node, guest } = delivery
    if (!only(node, ['state', 'revision', 'appliedRevision', 'expiresAt']) || !applied(node) ||
        !time(node.expiresAt) || Date.parse(node.expiresAt) <= Date.now() ||
        !only(guest, ['state', 'revision', 'appliedRevision', 'appliedAt', 'items', 'error']) || !applied(guest) ||
        !optional(guest, 'error', s => s === '') || !single(guest.items)) return false
    const installed = guest.items[0], item = delivery.items[0]
    return only(installed, ['id', 'name', 'delivery', 'version']) && proxy(installed) &&
      installed.id === item.id && installed.version === item.version
  } catch { return false }
}
