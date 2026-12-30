// Keep approvals and byte-identity checks independent: an operator cannot
// approve a different tree simply by leaving a confirmation dialog open.
function all(facts, keys) {
  return facts != null && keys.every(k => Object.hasOwn(facts, k) && facts[k] === true)
}

export function canSendDelta(facts) {
  return all(facts, ['manual', 'remoteUnchanged', 'approved', 'sameHead', 'sameIndex', 'sameTree', 'active'])
}

// Automatic collection can only stage an inspected checkpoint. This gate
// never substitutes for either upload or local-merge authorization.
export function canAutoStage(facts) {
  return all(facts, ['enabled', 'interactive', 'bound', 'eligible', 'current', 'active'])
}

export function canAdoptReview(facts) {
  return all(facts, ['resolved', 'intactBase', 'intactRemote', 'intactLocal', 'intactWorktree', 'approved', 'active'])
}
