import { isRecord } from '../shared/guards.js'
import { USER_RULES_FILE } from './paths.js'
import { changeStampedFile, readJson } from './persistence.js'
import { stampedFile } from './file-version.js'
import { sourceKeyOf } from '../shared/arr-instances.js'
import type { LocalItem, ResultItem } from './types.js'
import type { IgnoreKind } from '../shared/contracts.js'
import { parseIgnoreTargets, sameIgnoreTargets, type IgnoredTarget } from '../shared/ignore-targets.js'

export interface UserRules {
  mappings: Record<string, number>
  season_mappings?: Record<string, number[]>
  /** The rule keys (`exclusionRuleKey`) of every ignored season and part, whichever kind of ignore it is. */
  exclusions: string[]
  /**
   * The targets each ignore that lasts until its targets change was set against, by rule key; every other ignore
   * lasts until it is restored. Left out when there is none, as in rules saved before ignores had a kind.
   */
  ignore_targets?: Record<string, IgnoredTarget[]>
}

/** An ignore rule as stored: its kind, and for an ignore until the targets change, the targets it was set against. */
export type StoredIgnore = { kind: 'always' } | { kind: 'until_targets_change'; targets: IgnoredTarget[] }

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
  const ignoreTargets = isRecord(stored.ignore_targets)
    ? keptIgnoreTargets(
        exclusions,
        Object.fromEntries(
          Object.entries(stored.ignore_targets).flatMap(([key, value]) => {
            const targets = parseIgnoreTargets(value)
            return targets ? [[key, targets]] : []
          }),
        ),
      )
    : undefined
  return {
    mappings,
    season_mappings: seasonMappings,
    exclusions,
    ...(ignoreTargets ? { ignore_targets: ignoreTargets } : {}),
  }
}

/** The stored targets of the rules that still exist; undefined when none is left. */
function keptIgnoreTargets(
  exclusions: readonly string[],
  targets: Record<string, IgnoredTarget[]> | undefined,
): Record<string, IgnoredTarget[]> | undefined {
  if (!targets) return undefined
  const ruleKeys = new Set(exclusions)
  const kept = Object.entries(targets).filter(([key, value]) => ruleKeys.has(key) && value.length)
  return kept.length ? Object.fromEntries(kept) : undefined
}

/** Writes the rules, and keeps what was written as the rules the next read returns. */
export function saveUserRules(rules: UserRules, file = USER_RULES_FILE): Promise<void> {
  return changeUserRules(() => rules, file)
}

/**
 * Changes the rules as the writes before this one left them, and writes them off the event loop
 * (`changeStampedFile`): two changes made at once never lose either, and the written rules are the rules the next
 * read returns. A failed write rejects and leaves the previous rules.
 */
function changeUserRules(change: (rules: UserRules) => UserRules, file = USER_RULES_FILE): Promise<void> {
  return changeUserRulesFor(rules => ({ rules: change(rules), result: undefined }), file)
}

/** `changeUserRules` for a change that also answers a result, which the returned promise resolves with. */
function changeUserRulesFor<Result>(
  change: (rules: UserRules) => { rules: UserRules; result: Result },
  file = USER_RULES_FILE,
): Promise<Result> {
  return changeStampedFile(
    rulesFiles,
    file,
    current => {
      const { rules, result } = change(current)
      const exclusions = [...new Set(rules.exclusions)].sort()
      const ignoreTargets = keptIgnoreTargets(exclusions, rules.ignore_targets)
      const value: UserRules = {
        mappings: { ...rules.mappings },
        season_mappings: { ...rules.season_mappings },
        exclusions,
        ...(ignoreTargets ? { ignore_targets: ignoreTargets } : {}),
      }
      return { value, result }
    },
    { pretty: true, mode: 0o600 },
  )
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

/** The kind of the ignore rule with this key, or null when there is no such rule. */
function ruleKind(rules: UserRules, ruleKey: string): IgnoreKind | null {
  if (!ignoreRuleSet(rules).has(ruleKey)) return null
  return rules.ignore_targets?.[ruleKey] ? 'until_targets_change' : 'always'
}

/**
 * The ignore rule on a season (`part` is `''`) or one of its parts, as stored; null when there is none. A rule that
 * lasts until its targets change gives the targets it was set against, which `ignoreTargets` in
 * `shared/ignore-targets.ts` reads from a result in the same shape, for `sameIgnoreTargets` to compare.
 */
export function ignoreRuleOf(
  rules: UserRules,
  libraryKey: string,
  season: number | null,
  part: string,
): StoredIgnore | null {
  const key = exclusionRuleKey(libraryKey, season, part)
  const kind = ruleKind(rules, key)
  if (!kind) return null
  return kind === 'always' ? { kind } : { kind, targets: rules.ignore_targets![key] }
}

/** An ignore that lasts until its targets change, as stored: its rule, the season and part it is on, and its targets. */
export interface TargetIgnore {
  ruleKey: string
  /** The season's number, `0` for a movie. */
  season: number
  /** The part's label, `''` for a rule on the whole season. */
  part: string
  /** The targets it was set against. */
  targets: IgnoredTarget[]
}

/**
 * The ignores on a title's seasons and parts that last until their targets change, also those on seasons and parts
 * its results no longer have, in rule-key order.
 */
export function targetIgnoresOf(rules: UserRules, libraryKey: string): TargetIgnore[] {
  const prefix = `${libraryKey}:`
  return Object.entries(rules.ignore_targets ?? {})
    .filter(([key]) => key.startsWith(prefix) && ignoreRuleSet(rules).has(key))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .flatMap(([ruleKey, targets]) => {
      // The rest of an `exclusionRuleKey`: the season's number, then the part's label or `*` for the whole season.
      const scope = /^(\d+):(.+)$/.exec(ruleKey.slice(prefix.length))
      if (!scope) return []
      return [{ ruleKey, season: Number(scope[1]), part: scope[2] === '*' ? '' : scope[2], targets }]
    })
}

/**
 * Ends these ignores, in one write: each rule that still lasts until its targets change and is still set against the
 * targets given for it, as the scan that ends it read it, so a rule switched or set again meanwhile is kept. Resolves
 * with the keys of the rules it ended; a failed write rejects and keeps every rule.
 */
export function endTargetIgnores(
  ignores: readonly Pick<TargetIgnore, 'ruleKey' | 'targets'>[],
  file = USER_RULES_FILE,
): Promise<string[]> {
  if (!ignores.length) return Promise.resolve([])
  return changeUserRulesFor(rules => {
    const ended = ignores
      .filter(({ ruleKey, targets }) => {
        const stored = ruleKind(rules, ruleKey) === 'until_targets_change' ? rules.ignore_targets![ruleKey] : null
        return stored !== null && sameIgnoreTargets(stored, targets)
      })
      .map(({ ruleKey }) => ruleKey)
    const endedKeys = new Set(ended)
    const ignoreTargets = { ...rules.ignore_targets }
    for (const key of ended) delete ignoreTargets[key]
    return {
      rules: {
        ...rules,
        exclusions: rules.exclusions.filter(key => !endedKeys.has(key)),
        ignore_targets: ignoreTargets,
      },
      result: ended,
    }
  }, file)
}

/**
 * What the rules ignore of one result: the kind of ignore on its season, then on each of its part records, in
 * order, null where none is; null for a result of no library title, which no rule covers. Results with the same
 * reading under two sets of rules are given the same flags by `applyUserRulesToResults`.
 */
export function ignoredFlags(result: RuleScopedResult, rules = loadUserRules()): (IgnoreKind | null)[] | null {
  if (!result.library_key) return null
  const kind = (label: string) => ignoreRuleOf(rules, result.library_key!, result.season, label)?.kind ?? null
  return [kind(''), ...(result.parts || []).map(part => kind(part.label))]
}

/** `ignore_kind` as a read sets it: the kind, or nothing when not ignored. */
const kindField = (kind: IgnoreKind | null) => (kind ? { ignore_kind: kind } : {})

/**
 * The results with the user's ignore rules applied as they stand: `excluded` on a season the user ignored, and
 * `ignored` on every part a rule covers, each with the kind of ignore (`ignore_kind`). A rule on the unnamed part is
 * a rule on the whole season.
 */
export function applyUserRulesToResults<Result extends RuleScopedResult>(
  results: Result[],
  rules = loadUserRules(),
): (Result & { excluded?: boolean })[] {
  return results.map(result => {
    const flags = ignoredFlags(result, rules)
    if (!flags) return { ...result }
    const { ignore_kind: _season, ...rest } = result as Result & { ignore_kind?: IgnoreKind }
    return {
      ...rest,
      excluded: Boolean(flags[0]),
      ...kindField(flags[0]),
      ...(result.parts
        ? {
            parts: result.parts.map((part, index) => {
              const { ignore_kind: _part, ...record } = part
              return { ...record, ignored: Boolean(flags[index + 1]), ...kindField(flags[index + 1]) }
            }),
          }
        : {}),
    } as Result & { excluded?: boolean }
  })
}

/** Pins a library title to an AniList entry, or restores automatic matching with null. */
export function setTitleMapping(libraryKey: string, anilistId: number | null): Promise<void> {
  return changeUserRules(rules => {
    const mappings = { ...rules.mappings }
    if (anilistId === null) delete mappings[libraryKey]
    else mappings[libraryKey] = anilistId
    return { ...rules, mappings }
  })
}

/** Pins one season to AniList entries in episode order, or restores automatic matching with null. */
export function setSeasonMapping(libraryKey: string, season: number, anilistIds: number[] | null): Promise<void> {
  return changeUserRules(rules => {
    const mappings = { ...rules.season_mappings }
    if (anilistIds === null) delete mappings[seasonMappingKey(libraryKey, season)]
    else mappings[seasonMappingKey(libraryKey, season)] = anilistIds
    return { ...rules, season_mappings: mappings }
  })
}

/**
 * Ignores a season (`part` is `''`) or one of its parts, or restores it with `excluded` false. Given the targets it
 * has now, the ignore lasts until its targets change; otherwise it lasts until it is restored. Setting either kind
 * on an ignored season or part switches it, and the targets given replace any stored before.
 */
export function setExclusion(
  libraryKey: string,
  season: number,
  part: string,
  excluded: boolean,
  targets?: readonly IgnoredTarget[],
): Promise<void> {
  const key = exclusionRuleKey(libraryKey, season, part)
  return changeUserRules(rules => {
    const exclusions = new Set(rules.exclusions)
    const ignoreTargets = { ...rules.ignore_targets }
    delete ignoreTargets[key]
    if (excluded) exclusions.add(key)
    else exclusions.delete(key)
    if (excluded && targets?.length) ignoreTargets[key] = [...targets]
    return { ...rules, exclusions: [...exclusions], ignore_targets: ignoreTargets }
  })
}
