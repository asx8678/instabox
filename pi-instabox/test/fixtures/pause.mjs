export default function pause(pi) {
  pi.registerTool({
    name: 'fixture_pause',
    label: 'InstaBox fixture',
    description: 'Wait for an offline fixture decision.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_id, _params, _signal, _update, ctx) {
      const confirmed = await ctx.ui.confirm('InstaBox fixture', 'Continue offline fixture?')
      const text = confirmed === true ? 'piib:confirmed' : 'piib:denied'
      ctx.ui.notify(text, 'info')
      return { content: [{ type: 'text', text }] }
    },
  })
}
