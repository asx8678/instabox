export const networkPolicy = { outbound: 'restricted', allowDomains: ['api.deepseek.com'] }
export function proxyFixture(orgId, changes = {}) {
  const stamp = '2026-12-01T00:00:00Z'
  const item = { orgId, id: 'sec_123', name: 'PIIB_DEEPSEEK', delivery: 'proxy', version: 1,
    size: 32, createdAt: stamp, updatedAt: stamp, hosts: ['api.deepseek.com'], ...changes }
  const { name, id, version, delivery } = item
  const applied = { revision: 8, appliedRevision: 8, state: 'applied' }
  return { item, list: { items: [item] }, show: {
    items: [item], version: 1, secrets: [name], envSecrets: [], directSecrets: [],
    proxy: { ...applied, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    guest: { ...applied, items: [{ id, name, version, delivery }] },
  } }
}
