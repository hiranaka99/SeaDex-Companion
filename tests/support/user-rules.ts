import type { IgnoreKind } from '../../shared/contracts.js'
import type { IgnoredTarget } from '../../shared/ignore-targets.js'
import { USER_RULES_FILE } from '../../server/paths.js'
import { writeJsonAtomic } from '../../server/persistence.js'
import { exclusionRuleKey, type UserRules } from '../../server/user-rules.js'

export const saveUserRules = (rules: UserRules): void => writeJsonAtomic(USER_RULES_FILE, rules)

export function ignoreRuleOf(
  rules: UserRules,
  libraryKey: string,
  season: number | null,
  part: string,
): { kind: IgnoreKind; targets?: IgnoredTarget[] } | null {
  const key = exclusionRuleKey(libraryKey, season, part)
  if (!rules.exclusions.includes(key)) return null
  const targets = rules.ignore_targets?.[key]
  return targets ? { kind: 'until_targets_change', targets } : { kind: 'always' }
}
