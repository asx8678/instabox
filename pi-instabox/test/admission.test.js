import assert from 'node:assert/strict'
import test from 'node:test'
import { canActivateImage, canStartManaged, deadlines } from '../policy.js'

for (const [allow, good] of [
  [canActivateImage, { restored: true, verified: true, cleaned: true, approved: true, unchanged: true }],
  [canStartManaged, { promoted: true, identity: true, clean: true, approved: true, contained: true, withinDeadline: true }],
]) {
  test(allow.name + ' requires each explicit Boolean confirmation', () => {
    assert.equal(allow(good), true)
    assert.equal(allow(), false)
    assert.equal(allow(null), false)
    for (const key of Object.keys(good)) {
      const missing = { ...good }
      delete missing[key]
      assert.equal(allow(missing), false, key)
      assert.equal(allow(Object.assign(Object.create({ [key]: true }), missing)), false, key)
      for (const invalid of [false, null, undefined, 1, 'true', {}, [], Object(true)]) {
        assert.equal(allow({ ...good, [key]: invalid }), false, key)
      }
    }
  })
}

const minute = 60_000
const now = 1_800_000_000_000
const expiry = now + 120 * minute

test('cutoffs follow absolute expiry, not readiness, and subtract uncertainty exactly once', () => {
  for (const skew of [0, 1234, 30_000]) {
    const times = deadlines(expiry, now, skew)
    assert.deepEqual(times, {
      workUntil: now + 75 * minute - skew,
      inferenceUntil: now + 85 * minute - skew,
      retrieveAt: now + 90 * minute - skew,
      deleteAt: expiry,
    })
    assert.deepEqual(deadlines(expiry, now + 28 * minute, skew), times)
    assert.deepEqual(deadlines(expiry, times.workUntil - minute, skew), times)
    assert.throws(() => deadlines(expiry, times.workUntil - minute + 1, skew), /Insufficient/)
  }
})

test('reject stale or implausible expiry and excessive clock uncertainty', () => {
  assert.throws(() => deadlines(now, now, 0), /Insufficient/)
  assert.throws(() => deadlines(now - 1, now, 0), /Insufficient/)
  assert.throws(() => deadlines(expiry, now, 30_001), /skew/)
  const last = expiry + minute
  assert.equal(deadlines(last, now, 0).deleteAt, last)
  assert.throws(() => deadlines(last + 1, now, 30_000), /lifetime/)
  const max = 8_640_000_000_000_000
  assert.throws(() => deadlines(max + 1, max - 120 * minute, 0), /expiry/)
})

test('no missing, coerced or imprecise millisecond inputs', () => {
  assert.throws(() => deadlines(expiry, now), RangeError)
  for (const bad of [undefined, null, false, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 0.5, '0', {}]) {
    assert.throws(() => deadlines(bad, now, 0), RangeError)
    assert.throws(() => deadlines(120 * minute, bad, 0), RangeError)
    assert.throws(() => deadlines(expiry, now, bad), RangeError)
  }
  for (const bad of [String(expiry), new Date(expiry), expiry + 0.5]) {
    assert.throws(() => deadlines(bad, now, 0), RangeError)
  }
})
