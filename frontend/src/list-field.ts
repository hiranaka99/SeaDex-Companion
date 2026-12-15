function uniqueIgnoringCase(names: readonly string[]): string[] {
  const seen = new Set<string>()
  return names.filter(name => {
    const key = name.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export const parseList = (text: string): string[] =>
  uniqueIgnoringCase(
    text
      .split(/[,\n]/)
      .map(item => item.trim())
      .filter(Boolean),
  )

export const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item, index) => item.toLowerCase() === right[index].toLowerCase())

export const offeredSuggestions = (suggestions: readonly string[]): string[] => uniqueIgnoringCase(suggestions)
