// Reviewed, non-sensitive modules retrieved from the live pilots, not code
// downloaded by the test runner. Never execute a new worker result here.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { countDelivered } from './pilots/delivery.mjs'
import { chooseEventId } from './pilots/retry.mjs'

test('live coding samples match both independently approved file receipts', () => {
  const sha = name => createHash('sha256').update(readFileSync(new URL(`pilots/${name}.mjs`, import.meta.url))).digest('hex')
  assert.equal(sha('retry'), '047114eba327c1562a004045e7fa862f7d612b594a1ccbe0fb4b8c108abed0a6')
  assert.equal(sha('delivery'), 'ad166c0b5b4fd3008272b14e7754cb35490450b9a89b4b8f24b96b0f7ba73780')
})

test('retry sample: exercise the returned JavaScript including zero and non-coercing keys', () => {
  for (const key of [0, '0', '', 'a', 'b'])
    for (const old of [null, 0, '0', '', 'a', 'b'])
      for (const id of [null, 0, 1, 2])
        for (const next of [0, 1, 2]) {
          const expected = key === old ? id ?? next : next
          assert.equal(chooseEventId(key, old, id, next), expected)
        }
})

test('delivery sample: compare 22,621 frozen event sequences to an independent oracle', () => {
  const ids = [0, '0', 'a']
  const events = ids.flatMap(shipmentId => ['2', '10'].flatMap(attempt => ['failed', 'delivered']
    .map(status => Object.freeze({ shipmentId, attempt, status }))))
  let checked = 0
  function visit(batch) {
    const expected = ids.filter(id => {
      const group = batch.filter(event => event.shipmentId === id)
      const highest = Math.max(...group.map(event => Number(event.attempt)))
      return group.findLast(event => Number(event.attempt) === highest)?.status === 'delivered'
    }).length
    assert.equal(countDelivered(Object.freeze(batch)), expected)
    checked++
    if (batch.length < 4) for (const event of events) visit([...batch, event])
  }
  visit([])
  assert.equal(checked, 22621)
})
