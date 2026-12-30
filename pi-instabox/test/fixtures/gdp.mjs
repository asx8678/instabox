import { gdpSkillFiles } from '../../recipes.js'

// Only for fake-provider tests. The generated verifier has its own controls.
export function verifiedOutput(script) {
  if (!script.includes('PIIB_GDP ')) return 'PIIB_VERIFIED\n'
  const files = Object.fromEntries(gdpSkillFiles.map((path) => [path, 'b'.repeat(64)]))
  const evidence = {
    gdpWired: '0.75.1', typescript: '5.9.3', positive: 'proven', broken: 'refuted', skill: { source: 'unknown', files },
  }
  return 'PIIB_GDP ' + JSON.stringify(evidence) + '\nPIIB_VERIFIED\n'
}
