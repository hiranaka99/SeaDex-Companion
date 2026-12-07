/**
 * Remembers the values `compute` gives, by key, for the `limit` keys asked for last: a key asked for again gives the
 * value it is remembered by, without computing it anew, and asking for one more key than the limit forgets the key
 * asked for longest ago. `compute` is pure, so a forgotten key computes the same value again.
 */
export function boundedMemo<Key, Value>(limit: number, compute: (key: Key) => Value): (key: Key) => Value {
  // Least recently asked first.
  const remembered = new Map<Key, Value>()
  return key => {
    let value: Value
    if (remembered.has(key)) {
      value = remembered.get(key)!
      remembered.delete(key)
    } else value = compute(key)
    remembered.set(key, value)
    if (remembered.size > limit) remembered.delete(remembered.keys().next().value!)
    return value
  }
}
