import type { IgnoreKind } from '../../shared/contracts.js'
import { ignoreKindOf } from '../../shared/ignore-kinds.js'
import type { ResultItem } from './types.js'

/** An ignore rule as the library sets it: one season, or one of its parts, ignored or restored. */
export interface IgnoreRule {
  libraryKey: string
  /** The season number; null for a movie. */
  season: number | null
  /** The part's label; empty for the whole season. */
  part: string
  ignored: boolean
  /** How long the ignore lasts; `always` when left out. Read only when `ignored`. */
  kind?: IgnoreKind
}

/**
 * The results as they read once the rule is set, as the server reads them (`applyUserRulesToResults` in
 * `server/user-rules.ts`): a rule on the whole season sets the season's `excluded` and its unnamed part's `ignored`,
 * and a rule on a part sets `ignored` on the part records with its label, each with the rule's `ignore_kind`. A
 * result the rule does not change is kept as it was, and so are the results when it changes none.
 */
export function withIgnoreRule(results: ResultItem[], rule: IgnoreRule): ResultItem[] {
  const season = rule.season || 0
  const kind = rule.ignored ? ignoreKindOf(rule.kind) : undefined
  /** The flag and kind a covered record takes, or null when it already has them. */
  const covered = <R extends { ignore_kind?: IgnoreKind }>(record: R, flag: boolean | undefined, field: keyof R) => {
    if (flag === rule.ignored && record.ignore_kind === kind) return null
    const { ignore_kind: _kind, ...rest } = record
    return { ...rest, [field]: rule.ignored, ...(kind ? { ignore_kind: kind } : {}) } as R
  }
  let changed = false
  const next = results.map(result => {
    if (result.library_key !== rule.libraryKey || (result.season || 0) !== season) return result
    const seasonRecord = rule.part ? null : covered(result, result.excluded, 'excluded')
    const parts = result.parts || []
    const partRecords = parts.map(part => (part.label === rule.part ? covered(part, part.ignored, 'ignored') : null))
    if (!seasonRecord && partRecords.every(part => !part)) return result
    changed = true
    return {
      ...(seasonRecord ?? result),
      ...(partRecords.some(Boolean) ? { parts: parts.map((part, index) => partRecords[index] ?? part) } : {}),
    }
  })
  return changed ? next : results
}
