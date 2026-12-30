import assert from 'node:assert/strict'
import test from 'node:test'

export function countDelivered(events) {
  const latest = new Map()

  for (const event of events) {
    const previous = latest.get(event.shipmentId)
    if (!previous || Number(event.attempt) >= Number(previous.attempt)) {
      latest.set(event.shipmentId, event)
    }
  }

  let count = 0
  for (const event of latest.values()) {
    if (event.status === 'delivered') count++
  }
  return count
}

test('empty input', () => assert.equal(countDelivered([]), 0))

test('out-of-order retries use the highest numerical attempt', () => {
  assert.equal(countDelivered([
    { shipmentId: 'a', attempt: 10, status: 'failed' },
    { shipmentId: 'a', attempt: 2, status: 'delivered' }
  ]), 0)

  assert.equal(countDelivered([
    { shipmentId: 'a', attempt: 3, status: 'delivered' },
    { shipmentId: 'a', attempt: 1, status: 'failed' }
  ]), 1)
})

test('duplicate deliveries count each shipment only once', () => {
  assert.equal(countDelivered([
    { shipmentId: 'a', attempt: 1, status: 'delivered' },
    { shipmentId: 'a', attempt: 2, status: 'delivered' },
    { shipmentId: 'a', attempt: 2, status: 'delivered' }
  ]), 1)
})

test('later failure wins an equal-attempt tie', () => {
  assert.equal(countDelivered([
    { shipmentId: 'a', attempt: 2, status: 'delivered' },
    { shipmentId: 'a', attempt: 2, status: 'failed' }
  ]), 0)
})

test('later delivery wins an equal-attempt tie', () => {
  assert.equal(countDelivered([
    { shipmentId: 'a', attempt: 2, status: 'failed' },
    { shipmentId: 'a', attempt: 2, status: 'delivered' }
  ]), 1)
})

test('mixed shipment IDs are evaluated independently', () => {
  assert.equal(countDelivered([
    { shipmentId: 'a', attempt: 2, status: 'delivered' },
    { shipmentId: 'b', attempt: 1, status: 'delivered' },
    { shipmentId: 'c', attempt: 3, status: 'failed' },
    { shipmentId: 'a', attempt: 1, status: 'failed' },
    { shipmentId: 'b', attempt: 2, status: 'failed' },
    { shipmentId: 'c', attempt: 3, status: 'delivered' },
    { shipmentId: 'd', attempt: 1, status: 'pending' }
  ]), 2)
})

test('attempts are compared numerically rather than lexicographically', () => {
  assert.equal(countDelivered([
    { shipmentId: 'a', attempt: '2', status: 'delivered' },
    { shipmentId: 'a', attempt: '10', status: 'failed' }
  ]), 0)
})

test('does not mutate the input array or its events', () => {
  const events = Object.freeze([
    Object.freeze({ shipmentId: 'a', attempt: 2, status: 'delivered' }),
    Object.freeze({ shipmentId: 'a', attempt: 1, status: 'failed' }),
    Object.freeze({ shipmentId: 'b', attempt: 1, status: 'failed' })
  ])

  assert.equal(countDelivered(events), 1)
})