function uniqueIgnoringCase(names: readonly string[]): string[] {
  const seen = new Set<string>()
  return names.filter(name => {
    const key = name.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Splits at commas and line breaks, but keeps a known name that holds a comma whole. */
export function parseList(text: string, known: readonly string[] = []): string[] {
  const whole = known
    .filter(name => name.includes(','))
    .map(name => name.trim().toLowerCase())
    .sort((left, right) => right.length - left.length)
  const items: string[] = []
  let rest = text.trimStart()
  while (rest) {
    const lower = rest.toLowerCase()
    const name = whole.find(name => lower.startsWith(name) && /^\s*(?:[,\n]|$)/.test(rest.slice(name.length)))
    const end = name ? name.length : rest.search(/[,\n]|$/)
    items.push(rest.slice(0, end).trim())
    rest = rest.slice(end).replace(/^\s*[,\n]?\s*/, '')
  }
  return uniqueIgnoringCase(items.filter(Boolean))
}

export const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item, index) => item.toLowerCase() === right[index].toLowerCase())

export const offeredSuggestions = (suggestions: readonly string[]): string[] => uniqueIgnoringCase(suggestions)
