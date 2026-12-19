export function boundedMemo<Key, Value>(limit: number, compute: (key: Key) => Value): (key: Key) => Value {
  if (limit < 1) return key => compute(key)

  // On V8, starting a fresh Map iterator for every eviction can repeatedly scan thousands of deleted entries.
  interface Entry {
    key: Key
    value: Value
    older?: Entry
    newer?: Entry
  }

  const remembered = new Map<Key, Entry>()
  let oldest: Entry | undefined
  let newest: Entry | undefined
  return key => {
    let entry = remembered.get(key)
    if (entry) {
      if (!entry.newer) return entry.value
      entry.newer.older = entry.older
      if (entry.older) entry.older.newer = entry.newer
      else oldest = entry.newer
      entry.newer = undefined
    } else {
      entry = { key, value: compute(key) }
      remembered.set(key, entry)
    }

    entry.older = newest
    if (newest) newest.newer = entry
    else oldest = entry
    newest = entry
    if (remembered.size > limit && oldest?.newer) {
      remembered.delete(oldest.key)
      oldest = oldest.newer
      oldest.older = undefined
    }
    return entry.value
  }
}
