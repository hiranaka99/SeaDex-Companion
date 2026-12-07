import { isRecord } from '../shared/guards.js'
import { USER_RULES_FILE } from './paths.js'
import { readJson, writeJsonAtomic } from './persistence.js'
import { stampedFile } from './file-version.js'
import { sourceKeyOf } from '../shared/arr-instances.js'
import type { LocalItem, ResultItem } from './types.js'

export interface UserRules {
  mappings: Record<string, number>
  season_mappings?: Record<string, number[]>
  exclusions: string[]
}

const EMPTY_USER_RULES: UserRules = { mappings: {}, exclusions: [] }

/** The parsed rules files, kept until a file changes. */
const rulesFiles = stampedFile(parseUserRules)

/**
 * The user's rules as the file holds them. The file is parsed again only after it changed, so the rules are shared
 * between callers, who must not modify them: a change is saved with `saveUserRules`.
 */
export function loadUserRules(file = USER_RULES_FILE): UserRules {
  return rulesFiles.read(file)
}

function parseUserRules(file: string): UserRules {
  const raw = readJson<unknown>(file, EMPTY_USER_RULES, 'Could not read user rules')
  const stored: Partial<UserRules> = isRecord(raw) ? raw : EMPTY_USER_RULES
  const mappings = isRecord(stored.mappings)
    ? Object.fromEntries(
        Object.entries(stored.mappings)
          .filter(([key, value]) => key && Number.isInteger(value) && Number(value) > 0)
          .map(([key, value]) => [key, Number(value)]),
      )
    : {}
  const exclusions = Array.isArray(stored.exclusions)
    ? [
        ...new Set(stored.exclusions.filter((value): value is string => typeof value === 'string' && Boolean(value))),
      ].sort()
    : []
  const seasonMappings = isRecord(stored.season_mappings)
    ? Object.fromEntries(
        Object.entries(stored.season_mappings).filter(([key, ids]) => key && validSeasonMappingIds(ids)),
      )
    : {}
  return { mappings, season_mappings: seasonMappings, exclusions }
}

/** Writes the rules, and keeps what was written as the rules the next read returns. */
export function saveUserRules(rules: UserRules, file = USER_RULES_FILE): void {
  const saved: UserRules = {
    mappings: { ...rules.mappings },
    season_mappings: { ...rules.season_mappings },
    exclusions: [...new Set(rules.exclusions)].sort(),
  }
  writeJsonAtomic(file, saved, true, 0o600)
  rulesFiles.wrote(file, saved)
}

export function validSeasonMappingIds(ids: unknown): ids is number[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= 20 &&
    ids.every(id => Number.isSafeInteger(id) && id > 0) &&
    new Set(ids).size === ids.length
  )
}

export function seasonMappingKey(libraryKey: string, season: number): string {
  return `${libraryKey}:${season}`
}

export function libraryItemKey(item: Pick<LocalItem, 'arr' | 'id' | 'instance'>): string {
  return `${sourceKeyOf(item)}:item${item.id}`
}

export function exclusionRuleKey(libraryKey: string, season: number | null, part = ''): string {
  return `${libraryKey}:${season ?? 0}:${part || '*'}`
}

/** The fields exclusion rules read; callers keep whatever richer result type they pass in. */
type RuleScopedResult = Pick<ResultItem, 'library_key' | 'season' | 'parts'>

/** Each rules object's ignore rules as a set of rule keys, built once for every result read under those rules. */
const ignoreRuleSets = new WeakMap<UserRules, Set<string>>()

function ignoreRuleSet(rules: UserRules): Set<string> {
  let ruleKeys = ignoreRuleSets.get(rules)
  if (!ruleKeys) ignoreRuleSets.set(rules, (ruleKeys = new Set(rules.exclusions)))
  return ruleKeys
}

/**
 * What the rules ignore of one result: whether its season is ignored, then whether each of its part records is,
 * in order; null for a result of no library title, which no rule covers. Results with the same reading under two
 * sets of rules are given the same flags by `applyUserRulesToResults`.
 */
export function ignoredFlags(result: RuleScopedResult, rules = loadUserRules()): boolean[] | null {
  if (!result.library_key) return null
  const ruleKeys = ignoreRuleSet(rules)
  const season = result.season || 0
  const ignored = (label: string) => ruleKeys.has(exclusionRuleKey(result.library_key!, season, label))
  return [ignored(''), ...(result.parts || []).map(part => ignored(part.label))]
}

/**
 * The results with the user's ignore rules applied as they stand: `excluded` on a season the user ignored, and
 * `ignored` on every part a rule covers. A rule on the unnamed part is a rule on the whole season.
 */
export function applyUserRulesToResults<Result extends RuleScopedResult>(
  results: Result[],
  rules = loadUserRules(),
): (Result & { excluded?: boolean })[] {
  return results.map(result => {
    const flags = ignoredFlags(result, rules)
    if (!flags) return { ...result }
    return {
      ...result,
      excluded: flags[0],
      ...(result.parts ? { parts: result.parts.map((part, index) => ({ ...part, ignored: flags[index + 1] })) } : {}),
    }
  })
}

/** Pins a library title to an AniList entry, or restores automatic matching with null. */
export function setTitleMapping(libraryKey: string, anilistId: number | null): void {
  const rules = loadUserRules()
  const mappings = { ...rules.mappings }
  if (anilistId === null) delete mappings[libraryKey]
  else mappings[libraryKey] = anilistId
  saveUserRules({ ...rules, mappings })
}

/** Pins one season to AniList entries in episode order, or restores automatic matching with null. */
export function setSeasonMapping(libraryKey: string, season: number, anilistIds: number[] | null): void {
  const rules = loadUserRules()
  const mappings = { ...rules.season_mappings }
  if (anilistIds === null) delete mappings[seasonMappingKey(libraryKey, season)]
  else mappings[seasonMappingKey(libraryKey, season)] = anilistIds
  saveUserRules({ ...rules, season_mappings: mappings })
}

/** Keeps a season or one of its cours out of bulk downloads and notifications, or brings it back. */
export function setExclusion(libraryKey: string, season: number, part: string, excluded: boolean): void {
  const rules = loadUserRules()
  const exclusions = new Set(rules.exclusions)
  if (excluded) exclusions.add(exclusionRuleKey(libraryKey, season, part))
  else exclusions.delete(exclusionRuleKey(libraryKey, season, part))
  saveUserRules({ ...rules, exclusions: [...exclusions] })
}
