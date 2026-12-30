import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { candidate, original, specification, verify } from '../remote/retry.mjs'
import { chooseEventId } from './fixtures/retry.mjs'

const fix = 'eventKey === previousKey && previousId !== null ? previousId : nextId'
const failed = { passed: false, cases: 144 }
const rejected = { passed: false, cases: 0 }

test('fixture is the exact broken control', () => {
  assert.equal(readFileSync(new URL('./fixtures/retry.mjs', import.meta.url), 'utf8'), original)
  assert.equal(candidate('nextId'), original)
  assert.equal(chooseEventId('a', 'a', 0, 2), 2)
  assert.deepEqual(verify(original), failed)
  assert.match(specification, /raw JavaScript return expression/)
})

test('JS precedence, operand values, grouping and nested conditionals', () => {
  for (const expression of [fix,
    'eventKey !== previousKey || previousId === null ? nextId : previousId',
    'eventKey===previousKey?(previousId===null?nextId:previousId):nextId',
    'previousId === null ? nextId : previousKey !== eventKey ? nextId : previousId',
    '(previousId === null || eventKey !== previousKey) ? nextId : (previousId && previousId)',
    'previousId === null || eventKey !== previousKey && previousId !== null ? nextId : previousId',
    'eventKey === previousKey === (null === null) && previousId !== null ? previousId : nextId']) {
    assert.equal(candidate(expression), original.replace('return nextId', 'return ' + expression))
    assert.deepEqual(verify(candidate(expression)), { passed: true, cases: 144 })
  }
})

test('zero ID, new key and missing prior ID each matter', () => {
  for (const expression of [
    'eventKey === previousKey ? previousId || nextId : nextId',
    'previousId !== null ? previousId : nextId',
    'eventKey === previousKey ? previousId : nextId'])
    assert.deepEqual(verify(candidate(expression)), failed)
})

test('only bounded expressions inside the exact wrapper are accepted', () => {
  for (const expression of ['', ' ', 'undefined', '0', 'previousId == null', 'nextId;',
    'nextId\n', '\rnextId', '\tnextId', 'nextId\u2028', 'nextId //', 'nextId/* */',
    'nextId()', 'nextId.constructor', 'nextId[null]', 'null ?? nextId', 'nextId nextId',
    'eventKey ? previousId', 'eventKey ? : nextId', '(nextId', 'nextId)', 'nextId ||',
    'nextId\n}\nthrow null\n{', ' '.repeat(507) + 'nextId', '('.repeat(48) + 'nextId' + ')'.repeat(48)]) {
    assert.throws(() => candidate(expression), SyntaxError)
    assert.deepEqual(verify(original.replace('return nextId', 'return ' + expression)), rejected)
  }
  const good = candidate(fix)
  for (const source of [null, {}, [good], good + '\n', good.trim(), ' ' + good, good + good,
    good.replace('chooseEventId', 'other'), good.replace('return ', 'return\n')])
    assert.deepEqual(verify(source), rejected)
})
