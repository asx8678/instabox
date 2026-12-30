import assert from 'node:assert/strict'
import test from 'node:test'

export function countDelivered(events) {
  return events.filter(e => e.status === 'delivered').length
}

test('empty input', () => assert.equal(countDelivered([]), 0))
