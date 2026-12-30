// Developer check only. This proves decision logic, not the origin of each input.
import assert from 'node:assert/strict'
import { all, any, bool, fun, nat, proveDecision, yes } from 'gdp-wired'
import { canSendDelta, canAdoptReview, canAutoStage } from './sync-policy.js'
import { canConfirmPilot } from './coding-review.js'
import { canInferOffline } from './remote/autonomous.mjs'
import { canPassProject } from './remote/test-receipt.mjs'
import {
  canAccept, canActivateImage, canContinue, canControl, canDelete, canDispatch, canPublish, canStartManaged, deadlines,
} from './policy.js'

function proved(result, name) {
  assert.ok(result.proven === true && result.checked === true && !result.assumes, name)
}

function refuted(result) {
  assert.ok(result.proven === false && result.stuck === 'sat' && result.witness && !result.assumes)
  return result.witness
}

// Encode the exact Boolean truth table of each shipped predicate.
function check(decide, keys) {
  const record = (f) => Object.fromEntries(keys.map((key, i) => [key, f(key, i)]))
  const rows = Array.from({ length: 2 ** keys.length }, (_, mask) =>
    record((_, i) => Boolean(mask & (1 << i)))
  )
  const verdict = (fn) => {
    const accepted = rows.filter(fn)
    const model = fun(decide.name)
      .inputs(record(() => bool))
      .returns((x) => ({
        allow: any(...accepted.map((row) => all(...keys.map((k) => (row[k] ? x[k] : x[k].not()))))),
      }))
    for (const row of rows) assert.equal(model.run(row).allow, fn(row))
    return proveDecision(
      model.law(
        'allow iff every prerequisite holds',
        () => yes,
        ({ allow }, x) => allow.iff(all(...keys.map((k) => x[k])))
      )
    )
  }

  proved(verdict(decide), decide.name)
  for (const omitted of keys) {
    // Force one prerequisite true and require a replayable counterexample.
    const broken = (row) => decide({ ...row, [omitted]: true })
    const witness = refuted(verdict(broken))
    assert.deepEqual(witness, record(k => Number(k !== omitted)))
    const input = record(k => witness[k] === 1)
    assert.equal(broken(input), true)
    assert.equal(decide(input), false)
    for (const invalid of [undefined, null, 1, 'true']) {
      assert.equal(decide({ ...input, [omitted]: invalid }), false)
    }
  }
  console.log(
    decide.name,
    'checked without assumptions,',
    rows.length,
    'Boolean cases,',
    keys.length,
    'mutants refuted and replayed'
  )
}

check(canInferOffline, ['approved', 'dedicated', 'accepted', 'running', 'bound', 'unclaimed', 'withinDeadline'])
check(canPassProject, ['bound', 'sameTree', 'selected', 'admitted', 'drained', 'passed'])
check(canConfirmPilot, ['sealed', 'identity', 'independent', 'approved', 'sameCandidate', 'tested', 'brokenRejected'])
check(canAutoStage, ['enabled', 'interactive', 'bound', 'eligible', 'current', 'active'])
check(canPublish, ['managed', 'clean', 'verified', 'ready'])
check(canSendDelta, ['manual', 'remoteUnchanged', 'approved', 'sameHead', 'sameIndex', 'sameTree', 'active'])
check(canAdoptReview, ['resolved', 'intactBase', 'intactRemote', 'intactLocal', 'intactWorktree', 'approved', 'active'])
check(canDelete, ['owned', 'matches', 'confirmed'])
check(canContinue, ['workspace', 'accepted', 'idle', 'noDecision', 'guardOpen', 'withinDeadline', 'capacity'])
check(canDispatch, ['claimed', 'currentAttempt', 'currentEpoch', 'pristine', 'guardArmed'])
check(canAccept, ['dispatching', 'started', 'sessionMatches', 'guardArmed'])
check(canControl, ['currentAttempt', 'currentEpoch', 'currentRevision', 'open', 'leaseMatches'])
check(canStartManaged, ['promoted', 'identity', 'clean', 'approved', 'contained', 'withinDeadline'])
check(canActivateImage, ['restored', 'verified', 'cleaned', 'approved', 'unchanged'])

// Model natural milliseconds. Cross-check the JS arithmetic at the boundaries;
// type, sign and precision checks on external values belong to the tests.
const minute = 60_000
function windowModel(ignoreSkew) {
  const model = fun('deadlines')
    .inputs({ deleteAt: nat, now: nat, skewMs: nat })
    .returns(({ deleteAt, now, skewMs }) => {
      const safe = ignoreSkew ? deleteAt : deleteAt.minus(skewMs)
      const workUntil = safe.minus(45 * minute)
      const allow = all(skewMs.atMost(30_000), deleteAt.atMost(8_640_000_000_000_000),
        deleteAt.atMost(now.plus(121 * minute)), workUntil.atLeast(now.plus(minute)))
      return { allow, workUntil, inferenceUntil: safe.minus(35 * minute), retrieveAt: safe.minus(30 * minute) }
    })
  const result = proveDecision(model.law('exact admission window and reserved intervals', () => yes,
    ({ allow, workUntil, inferenceUntil, retrieveAt }, { deleteAt, now, skewMs }) => all(
      allow.iff(all(skewMs.atMost(30_000), deleteAt.atMost(8_640_000_000_000_000),
        deleteAt.atLeast(now.plus(46 * minute).plus(skewMs)), deleteAt.atMost(now.plus(121 * minute)))),
      allow.implies(all(workUntil.plus(10 * minute).eq(inferenceUntil),
        inferenceUntil.plus(5 * minute).eq(retrieveAt), retrieveAt.plus(30 * minute).plus(skewMs).eq(deleteAt)))
    )))
  function replay(input) {
    const { allow, ...times } = model.run(input)
    const run = () => deadlines(input.deleteAt, input.now, ignoreSkew ? 0 : input.skewMs)
    if (allow) assert.deepEqual(run(), { ...times, deleteAt: input.deleteAt })
    else assert.throws(run, RangeError)
    return allow ? times : null
  }
  return { result, replay }
}

const safe = windowModel(false), broken = windowModel(true)
proved(safe.result, 'deadlines')
const input = refuted(broken.result)
assert.notDeepEqual(broken.replay(input), safe.replay(input))
for (const skewMs of [0, 30_000, 30_001]) {
  const now = 1_800_000_000_000, first = now + 46 * minute + skewMs, last = now + 121 * minute
  for (const deleteAt of [first - 1, first, last, last + 1]) safe.replay({ now, deleteAt, skewMs })
}
console.log('deadlines: natural-ms model checked without assumptions, ignored-skew mutant refuted and replayed')
