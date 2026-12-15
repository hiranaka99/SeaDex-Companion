import type { IgnoreKind } from '../../shared/contracts.js'
import { ignoreKindOf } from '../../shared/ignore-kinds.js'
import type { ResultItem } from './types.js'

export interface IgnoreRule {
  libraryKey: string
  season: number | null
  part: string
  ignored: boolean
  kind?: IgnoreKind
}

export function withIgnoreRule(results: ResultItem[], rule: IgnoreRule): ResultItem[] {
  const season = rule.season || 0
  const kind = rule.ignored ? ignoreKindOf(rule.kind) : undefined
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
