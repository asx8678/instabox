const prefix = 'export function chooseEventId(eventKey, previousKey, previousId, nextId) {\n  return '
const suffix = '\n}\n'
export const original = prefix + 'nextId' + suffix

export const specification = `Fix chooseEventId(eventKey, previousKey, previousId, nextId), which currently returns nextId.
Reuse previousId if and only if eventKey strictly equals previousKey and previousId is not null. Zero is a valid ID. Otherwise return nextId.
Reply with only the raw JavaScript return expression on a single line, no markdown, explanation, return keyword or semicolon.
Use only eventKey, previousKey, previousId, nextId, null, parentheses, ===, !==, &&, ||, and conditional ?: (nesting allowed). ASCII spaces only for whitespace, at most 512 characters and 96 tokens.`

function invalid() { throw new SyntaxError('Invalid retry expression') }

// Parse into fixed operations on a case, never executable source.
function parse(expression) {
  if (typeof expression !== 'string' || expression.length > 512) invalid()
  const tokens = expression.match(/[a-zA-Z]+|===|!==|&&|\|\||[^ ]/g) ?? []
  if (tokens.length > 96) invalid()
  let index = 0
  function take(token) {
    if (tokens[index] !== token) return false
    index++
    return true
  }
  function atom() {
    if (take('(')) {
      const inner = conditional()
      if (!take(')')) invalid()
      return inner
    }
    if (take('null')) return () => null
    const name = tokens[index++]
    if (!['eventKey', 'previousKey', 'previousId', 'nextId'].includes(name)) invalid()
    return row => row[name]
  }
  function equality() {
    let result = atom()
    while (take('===') || take('!==')) {
      const equal = tokens[index - 1] === '===', left = result, right = atom()
      result = row => (left(row) === right(row)) === equal
    }
    return result
  }
  function and() {
    let result = equality()
    while (take('&&')) {
      const left = result, right = equality()
      result = row => left(row) && right(row)
    }
    return result
  }
  function conditional() {
    let result = and()
    while (take('||')) {
      const left = result, right = and()
      result = row => left(row) || right(row)
    }
    if (!take('?')) return result
    const yes = conditional()
    if (!take(':')) invalid()
    const no = conditional()
    return row => result(row) ? yes(row) : no(row)
  }
  const run = conditional()
  if (index !== tokens.length) invalid()
  return run
}

export function candidate(expression) {
  parse(expression)
  return prefix + expression + suffix
}

export function verify(source) {
  const rejected = { passed: false, cases: 0 }
  if (typeof source !== 'string' || source.length > prefix.length + 512 + suffix.length ||
      !source.startsWith(prefix) || !source.endsWith(suffix)) return rejected
  let run
  try { run = parse(source.slice(prefix.length, -suffix.length)) }
  catch (error) {
    if (error instanceof SyntaxError) return rejected
    throw error
  }
  let passed = true, cases = 0
  for (const eventKey of ['', 'a', 'b'])
    for (const previousKey of [null, '', 'a', 'b'])
      for (const previousId of [null, 0, 1, 2])
        for (const nextId of [0, 1, 2]) {
          const expected = eventKey === previousKey && previousId !== null ? previousId : nextId
          if (run({ eventKey, previousKey, previousId, nextId }) !== expected) passed = false
          cases++
        }
  return { passed, cases }
}
