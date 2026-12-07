/** A typed list of names: split at commas and line breaks, trimmed, each name once regardless of case. */
export const parseList = (text: string): string[] => {
  const seen = new Set<string>()
  return text
    .split(/[,\n]/)
    .map(item => item.trim())
    .filter(item => item && !seen.has(item.toLowerCase()) && Boolean(seen.add(item.toLowerCase())))
}

/** The same names in the same order, ignoring case. */
export const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item, index) => item.toLowerCase() === right[index].toLowerCase())

/** The suggestions a list field offers: each name once, ignoring case, in its first spelling and position. */
export function offeredSuggestions(suggestions: readonly string[]): string[] {
  const seen = new Set<string>()
  return suggestions.filter(suggestion => {
    const name = suggestion.toLowerCase()
    if (seen.has(name)) return false
    seen.add(name)
    return true
  })
}
