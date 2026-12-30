// Fail closed if a prerequisite is absent or a non-Boolean value.
export function canPublish({ managed, clean, verified, ready }) {
  return managed === true && clean === true && verified === true && ready === true
}

export function canDelete({ owned, matches, confirmed }) {
  return owned === true && matches === true && confirmed === true
}

// A missing fact cannot be supplied by an inherited default.
function allConfirmed(facts, keys) {
  return facts != null && keys.every(k => Object.hasOwn(facts, k) && facts[k] === true)
}

export function canStartManaged(facts) {
  return allConfirmed(facts, ['promoted', 'identity', 'clean', 'approved', 'contained', 'withinDeadline'])
}

export function canActivateImage(facts) {
  return allConfirmed(facts, ['restored', 'verified', 'cleaned', 'approved', 'unchanged'])
}

export const idleSeconds = 10 * 60

// Continuations are new prompts in a single live service, not a new launch.
export function canContinue(facts) {
  return allConfirmed(facts, ['workspace', 'accepted', 'idle', 'noDecision', 'guardOpen', 'withinDeadline', 'capacity'])
}

const minute = 60_000
const instant = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 8_640_000_000_000_000

// Use the provider's absolute expiry. Allow one minute of provider rounding
// on the requested lifetime, never add it to any cutoff.
export function deadlines(deleteAt, now, skewMs) {
  if (!instant(deleteAt) || !instant(now)) throw new RangeError('Invalid provider expiry or current time.')
  if (!Number.isSafeInteger(skewMs) || skewMs < 0 || skewMs > 30_000)
    throw new RangeError('Missing or excessive clock skew.')
  if (deleteAt - now > 121 * minute) throw new RangeError('Unexpected provider lifetime.')
  const safe = deleteAt - skewMs
  const workUntil = safe - 45 * minute
  if (workUntil - now < minute) throw new RangeError('Insufficient remaining work time.')
  return { workUntil, inferenceUntil: safe - 35 * minute, retrieveAt: safe - 30 * minute, deleteAt }
}

// Only the winner of the atomic claim may supply claimed: true.
export function canDispatch({ claimed, currentAttempt, currentEpoch, pristine, guardArmed }) {
  return (
    claimed === true &&
    currentAttempt === true &&
    currentEpoch === true &&
    pristine === true &&
    guardArmed === true
  )
}

export function canAccept({ dispatching, started, sessionMatches, guardArmed }) {
  return dispatching === true && started === true && sessionMatches === true && guardArmed === true
}

export function canControl({ currentAttempt, currentEpoch, currentRevision, open, leaseMatches }) {
  return (
    currentAttempt === true &&
    currentEpoch === true &&
    currentRevision === true &&
    open === true &&
    leaseMatches === true
  )
}
