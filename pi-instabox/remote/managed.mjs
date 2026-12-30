import { join } from 'node:path'
import { launchContained } from './containment.mjs'
import { canStartManaged } from '../policy.js'
import { publish } from '../storage.js'

// Invoked only by the service-owned RPC controller. No inherited provider,
// runner, env overrides or project code are used to select the workload.
export async function startManaged(input) {
  const { jobId, epoch, sessionId, deadline } = input
  const work = join(process.cwd(), 'work')
  publish(join(work, 'session.json'), { sessionId, ...(input.coding && { coding: input.coding }) })
  const scope = await launchContained({ jobId, epoch, deadline, runtime: '/opt/pi-instabox/runtime', work })
  return {
    ...scope,
    async ready() {
      await scope.ready()
      if (!canStartManaged({
        promoted: input.approval.imageDigest === input.imageDigest,
        identity: input.approval.jobId === jobId && input.approval.epoch === epoch,
        clean: input.approval.clean, approved: input.approval.approved,
        contained: true, withinDeadline: Date.now() < deadline,
      })) throw Error('Workload preflight failed.')
    },
  }
}
