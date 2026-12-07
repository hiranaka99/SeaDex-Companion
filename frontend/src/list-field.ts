/** Each name once, ignoring case, in its first spelling and position. */
function uniqueIgnoringCase(names: readonly string[]): string[] {
  const seen = new Set<string>()
  return names.filter(name => {
    const key = name.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** A typed list of names: split at commas and line breaks, trimmed, each name once regardless of case. */
export const parseList = (text: string): string[] =>
  uniqueIgnoringCase(
    text
      .split(/[,\n]/)
      .map(item => item.trim())
      .filter(Boolean),
  )

/** The same names in the same order, ignoring case. */
export const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item, index) => item.toLowerCase() === right[index].toLowerCase())

/** The suggestions a list field offers: each name once, ignoring case, in its first spelling and position. */
export const offeredSuggestions = (suggestions: readonly string[]): string[] => uniqueIgnoringCase(suggestions)
