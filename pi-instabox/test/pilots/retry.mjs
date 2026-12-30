export function chooseEventId(eventKey, previousKey, previousId, nextId) {
  return eventKey === previousKey && previousId !== null ? previousId : nextId
}
