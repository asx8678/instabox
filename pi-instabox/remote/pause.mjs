// The only action enabled for the controlled pilot. No paths or executable
// content are supplied by the prompt, model or operator reply.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export default function pause(pi) {
  pi.registerTool({
    name: 'fixture_pause', label: 'InstaBox diagnostic', description: 'Wait for a one-time decision.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_id, _params, signal, _update, ctx) {
      const confirmed = await ctx.ui.confirm('InstaBox fixture', 'Continue offline fixture?', { signal })
      signal?.throwIfAborted()
      if (confirmed === true) writeFileSync(join(process.cwd(), 'repo', 'instabox-diagnostic.txt'),
        'InstaBox diagnostic approved once.\n', { flag: 'wx', mode: 0o600 })
      const text = confirmed === true ? 'piib:confirmed' : 'piib:denied'
      ctx.ui.notify(text, 'info')
      return { content: [{ type: 'text', text }] }
    },
  })
}
