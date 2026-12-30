// Inlined into the installer, verifier and clone probe. Pi 1.12 still enables
// this exact upstream skill. No other diagnostic or modified file qualifies.
export function pinnedGdpNotice(diagnostics, skill, entry, sha256) {
  const [d] = diagnostics
  return diagnostics.length === 1 && d.type === 'warning' && !d.collision &&
    d.message === 'description exceeds 1024 characters (1210)' &&
    d.path === entry && skill.filePath === entry && !skill.disableModelInvocation &&
    sha256 === 'ae634b77057da65dcb816f4a38cc4c0be28f6a943ca8103655ecb102fe62e99d'
}
