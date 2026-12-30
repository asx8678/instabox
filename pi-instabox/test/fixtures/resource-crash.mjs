// A separate, file-backed provider lets the test kill the actual manager at
// either edge of a mutation and inspect it from a new process.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { manage } from '../../manager.js'
import { publish } from '../../storage.js'

export const scope = { endpoint: 'https://fixture.invalid', account: '1', workspace: 'org_a' }
export function fake(home, crash) {
  const file = join(home, 'cloud.json')
  const cloud = existsSync(file) ? JSON.parse(readFileSync(file)) : { mutations: [] }
  function mutate(kind, change) {
    if (crash === kind + ':before') process.exit(17)
    const result = change()
    cloud.mutations.push(kind)
    publish(file, cloud, true)
    if (crash === kind + ':after') process.exit(17)
    return result
  }
  async function run(args, { input }) {
    const [verb, id] = args
    const value = (key) => args[args.indexOf(key) + 1]
    const template = { id: 'agent-browser', version: '2026.1', creatable: true }
    if (verb === 'templates') return { templates: [template] }
    if (verb === 'create') return mutate('create', () => cloud.vm = {
      id: 'm_test', template, name: value('--name'), orgId: value('--org'), metadata: { piib: value('--meta').slice(5) },
      state: 'running', runtime: { ready: true }, vault: false, deleteAt: new Date(Date.now() + 3600000).toISOString(),
    })
    if (verb === 'ls') return cloud.vm ? [cloud.vm] : []
    if (verb === 'get') return cloud.vm
    if (verb === 'secrets') return { secrets: [], items: [], directSecrets: [], envSecrets: [] }
    if (verb === 'exec') return { exitCode: 0, timedOut: false, truncated: false,
      stdout: input.includes('PIIB_VERIFIED') ? 'PIIB_VERIFIED' : 'PIIB_INSTALLED' }
    if (verb === 'rm') return mutate('remove', () => ({ id, deleted: delete cloud.vm }))
    if (verb === 'snapshot' && id === 'ls') return cloud.snap ? [cloud.snap] : []
    if (verb === 'snapshot' && id === 'save') return mutate('save', () => cloud.snap = {
      id: 'sn_test', name: value('--name'), status: 'ready', sourceMachineId: args[2], orgId: scope.workspace,
    })
    if (verb === 'snapshot' && id === 'rm') return mutate('delete', () => ({ id: args[2], deleted: delete cloud.snap }))
    throw Error('Unexpected provider operation.')
  }
  run.scope = async () => scope
  return run
}

if (import.meta.main && process.argv[2]) {
  const [, , home, crash] = process.argv
  const options = { home, run: fake(home, crash), confirm: async () => true }
  await manage({ action: 'build', target: 'pi' }, options)
  if (crash.startsWith('delete:')) await manage({ action: 'delete', target: 'sn_test' }, options)
}
