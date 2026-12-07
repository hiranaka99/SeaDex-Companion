import type { ResultItem } from '../../shared/contracts.js'

/** An ignore rule as the library sets it: one season, or one of its parts, ignored or restored. */
export interface IgnoreRule {
  libraryKey: string
  /** The season number; null for a movie. */
  season: number | null
  /** The part's label; empty for the whole season. */
  part: string
  ignored: boolean
}

/**
 * The results as they read once the rule is set, as the server reads them (`applyUserRulesToResults` in
 * `server/user-rules.ts`): a rule on the whole season sets the season's `excluded` and its unnamed part's `ignored`,
 * and a rule on a part sets `ignored` on the part records with its label. A result the rule does not change is kept
 * as it was, and so are the results when it changes none.
 */
export function withIgnoreRule(results: ResultItem[], rule: IgnoreRule): ResultItem[] {
  const season = rule.season || 0
  let changed = false
  const next = results.map(result => {
    if (result.library_key !== rule.libraryKey || (result.season || 0) !== season) return result
    const seasonChanges = !rule.part && result.excluded !== rule.ignored
    const parts = result.parts || []
    const partChanges = parts.some(part => part.label === rule.part && part.ignored !== rule.ignored)
    if (!seasonChanges && !partChanges) return result
    changed = true
    return {
      ...result,
      ...(seasonChanges ? { excluded: rule.ignored } : {}),
      ...(partChanges
        ? { parts: parts.map(part => (part.label === rule.part ? { ...part, ignored: rule.ignored } : part)) }
        : {}),
    }
  })
  return changed ? next : results
}
