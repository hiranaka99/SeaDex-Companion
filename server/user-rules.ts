import { isRecord } from '../shared/guards.js'
import { addToList } from '../shared/maps.js'
import { USER_RULES_FILE } from './paths.js'
import { changeStampedFile, readJson } from './persistence.js'
import { stampedFile } from './file-version.js'
import { sourceKeyOf } from '../shared/arr-instances.js'
import { partLabel, seasonPart, type SeasonPartsSource } from '../shared/season-parts.js'
import type { LocalItem, ResultItem } from './types.js'
import type { IgnoreKind } from '../shared/contracts.js'
import { parseIgnoreTargets, sameIgnoreTargets, type IgnoredTarget } from '../shared/ignore-targets.js'

export interface UserRules {
  mappings: Record<string, number>
  season_mappings?: Record<string, number[]>
  exclusions: string[]
  ignore_targets?: Record<string, IgnoredTarget[]>
  /** The AniList entry of the part each rule was set on, by rule key. Missing for rules saved by 3.6.3 or earlier. */
  ignored_entries?: Record<string, number>
}

export type StoredIgnore = { kind: 'always' } | { kind: 'until_targets_change'; targets: IgnoredTarget[] }

const EMPTY_USER_RULES: UserRules = { mappings: {}, exclusions: [] }

const rulesFiles = stampedFile(parseUserRules)

/** The rules are shared between callers, who must not modify them: every change goes through `changeUserRules`. */
export function loadUserRules(file = USER_RULES_FILE): UserRules {
  return rulesFiles.read(file)
}

function parseUserRules(file: string): UserRules {
  const raw = readJson<unknown>(file, EMPTY_USER_RULES, 'Could not read user rules')
  const stored: Partial<UserRules> = isRecord(raw) ? raw : EMPTY_USER_RULES
  const mappings = anilistIdsByKey(stored.mappings)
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
  const ignoredEntries = ofRules(exclusions, anilistIdsByKey(stored.ignored_entries))
  return {
    mappings,
    season_mappings: seasonMappings,
    exclusions,
    ...(ignoreTargets ? { ignore_targets: ignoreTargets } : {}),
    ...(ignoredEntries ? { ignored_entries: ignoredEntries } : {}),
  }
}

const anilistIdsByKey = (stored: unknown): Record<string, number> =>
  isRecord(stored)
    ? Object.fromEntries(
        Object.entries(stored)
          .filter(([key, value]) => key && Number.isInteger(value) && Number(value) > 0)
          .map(([key, value]) => [key, Number(value)]),
      )
    : {}

function ofRules<Value>(
  exclusions: readonly string[],
  values: Record<string, Value> | undefined,
): Record<string, Value> | undefined {
  if (!values) return undefined
  const ruleKeys = new Set(exclusions)
  const kept = Object.entries(values).filter(([key]) => ruleKeys.has(key))
  return kept.length ? Object.fromEntries(kept) : undefined
}

const keptIgnoreTargets = (exclusions: readonly string[], targets: Record<string, IgnoredTarget[]> | undefined) =>
  ofRules(exclusions, targets && Object.fromEntries(Object.entries(targets).filter(([, value]) => value.length)))

export function saveUserRules(rules: UserRules, file = USER_RULES_FILE): Promise<void> {
  return changeUserRules(() => rules, file)
}

function changeUserRules(change: (rules: UserRules) => UserRules, file = USER_RULES_FILE): Promise<void> {
  return changeUserRulesFor(rules => ({ rules: change(rules), result: undefined }), file)
}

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
      const ignoredEntries = ofRules(exclusions, rules.ignored_entries)
      const value: UserRules = {
        mappings: { ...rules.mappings },
        season_mappings: { ...rules.season_mappings },
        exclusions,
        ...(ignoreTargets ? { ignore_targets: ignoreTargets } : {}),
        ...(ignoredEntries ? { ignored_entries: ignoredEntries } : {}),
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

type RuleScopedResult = Pick<ResultItem, 'library_key' | 'season' | 'parts'>

const ignoreRuleSets = new WeakMap<UserRules, Set<string>>()

function ignoreRuleSet(rules: UserRules): Set<string> {
  let ruleKeys = ignoreRuleSets.get(rules)
  if (!ruleKeys) ignoreRuleSets.set(rules, (ruleKeys = new Set(rules.exclusions)))
  return ruleKeys
}

function ruleKind(rules: UserRules, ruleKey: string): IgnoreKind | null {
  if (!ignoreRuleSet(rules).has(ruleKey)) return null
  return rules.ignore_targets?.[ruleKey] ? 'until_targets_change' : 'always'
}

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

/**
 * The rule set on "Cour 1" of a season that is that part alone now, without a label. Only the same AniList entry counts:
 * under another match the rule would hide episodes nobody ignored.
 */
function firstPartRule(rules: UserRules, libraryKey: string, season: number | null, anilistId: number | null) {
  const key = exclusionRuleKey(libraryKey, season, partLabel(0))
  return anilistId !== null && ignoreRuleSet(rules).has(key) && rules.ignored_entries?.[key] === anilistId ? key : null
}

export interface TargetIgnore {
  ruleKey: string
  season: number
  part: string
  targets: IgnoredTarget[]
}

function ruleScope(ruleKey: string): { libraryKey: string; season: number; part: string } | null {
  const scope = /^([^:]+:[^:]+):(\d+):(.+)$/.exec(ruleKey)
  if (!scope) return null
  const [, libraryKey, season, part] = scope
  return { libraryKey, season: Number(season), part: part === '*' ? '' : part }
}

export function targetIgnoresByTitle(rules: UserRules): Map<string, TargetIgnore[]> {
  const byTitle = new Map<string, TargetIgnore[]>()
  const targets = rules.ignore_targets ?? {}
  const active = ignoreRuleSet(rules)
  for (const ruleKey of Object.keys(targets).sort()) {
    if (!active.has(ruleKey)) continue
    const scope = ruleScope(ruleKey)
    if (!scope) continue
    const { libraryKey, season, part } = scope
    addToList(byTitle, libraryKey, { ruleKey, season, part, targets: targets[ruleKey] })
  }
  return byTitle
}

type JudgedIgnore = Pick<TargetIgnore, 'ruleKey' | 'targets'>

function stillStored(rules: UserRules, { ruleKey, targets }: JudgedIgnore): boolean {
  const stored = ruleKind(rules, ruleKey) === 'until_targets_change' ? rules.ignore_targets![ruleKey] : null
  return stored !== null && sameIgnoreTargets(stored, targets)
}

export function renewTargetIgnores(
  ignores: readonly (JudgedIgnore & { current: IgnoredTarget[] })[],
  file = USER_RULES_FILE,
): Promise<void> {
  return changeUserRules(
    rules => ({
      ...rules,
      ignore_targets: {
        ...rules.ignore_targets,
        ...Object.fromEntries(
          ignores.filter(ignore => stillStored(rules, ignore)).map(({ ruleKey, current }) => [ruleKey, current]),
        ),
      },
    }),
    file,
  )
}

export function endTargetIgnores(ignores: readonly JudgedIgnore[], file = USER_RULES_FILE): Promise<string[]> {
  if (!ignores.length) return Promise.resolve([])
  return changeUserRulesFor(rules => {
    const ended = ignores.filter(ignore => stillStored(rules, ignore)).map(({ ruleKey }) => ruleKey)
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

export function ignoredFlags(result: RuleScopedResult, rules = loadUserRules()): (IgnoreKind | null)[] | null {
  if (!result.library_key) return null
  const { library_key: libraryKey, season, parts = [] } = result
  const kind = (label: string) => ignoreRuleOf(rules, libraryKey, season, label)?.kind ?? null
  const [only] = parts
  if (parts.length === 1 && !only.label && !kind('')) {
    const ruleKey = firstPartRule(rules, libraryKey, season, only.anilist_id)
    const ofPart = ruleKey === null ? null : ruleKind(rules, ruleKey)
    return [ofPart, ofPart]
  }
  return [kind(''), ...parts.map(part => kind(part.label))]
}

const kindField = (kind: IgnoreKind | null) => (kind ? { ignore_kind: kind } : {})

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

export function setTitleMapping(libraryKey: string, anilistId: number | null): Promise<void> {
  return changeUserRules(rules => {
    const mappings = { ...rules.mappings }
    if (anilistId === null) delete mappings[libraryKey]
    else mappings[libraryKey] = anilistId
    return { ...rules, mappings }
  })
}

export function setSeasonMapping(libraryKey: string, season: number, anilistIds: number[] | null): Promise<void> {
  return changeUserRules(rules => {
    const mappings = { ...rules.season_mappings }
    if (anilistIds === null) delete mappings[seasonMappingKey(libraryKey, season)]
    else mappings[seasonMappingKey(libraryKey, season)] = anilistIds
    return { ...rules, season_mappings: mappings }
  })
}

/** `anilistId` is the AniList entry of the part, so the rule is found again when a scan gives the part another label. */
export function setExclusion(
  libraryKey: string,
  season: number,
  part: string,
  excluded: boolean,
  targets?: readonly IgnoredTarget[],
  anilistId: number | null = null,
): Promise<void> {
  const own = exclusionRuleKey(libraryKey, season, part)
  return changeUserRules(rules => {
    const exclusions = new Set(rules.exclusions)
    const ignoreTargets = { ...rules.ignore_targets }
    const ignoredEntries = { ...rules.ignored_entries }
    const ofFirstPart = part ? null : firstPartRule(rules, libraryKey, season, anilistId)
    const key = exclusions.has(own) ? own : (ofFirstPart ?? own)
    for (const ruleKey of [own, ...(ofFirstPart ? [ofFirstPart] : [])]) {
      exclusions.delete(ruleKey)
      delete ignoreTargets[ruleKey]
      delete ignoredEntries[ruleKey]
    }
    if (excluded) {
      exclusions.add(key)
      if (targets?.length) ignoreTargets[key] = [...targets]
      if (anilistId !== null && (part || key === ofFirstPart)) ignoredEntries[key] = anilistId
    }
    return { ...rules, exclusions: [...exclusions], ignore_targets: ignoreTargets, ignored_entries: ignoredEntries }
  })
}

type RuledSeason = SeasonPartsSource & Pick<ResultItem, 'library_key'>

/** Rules saved by 3.6.3 or earlier name a part by its label alone, so each learns its entry while the season has it. */
export async function nameIgnoredEntries(results: readonly RuledSeason[], file = USER_RULES_FILE): Promise<void> {
  const unnamed = (rules: UserRules) => rules.exclusions.filter(key => !rules.ignored_entries?.[key])
  if (!unnamed(loadUserRules(file)).some(key => ruleScope(key)?.part)) return
  const seasons = new Map(results.map(result => [`${result.library_key}:${result.season ?? 0}`, result]))
  const learned = (rules: UserRules) =>
    unnamed(rules).flatMap(key => {
      const scope = ruleScope(key)
      const season = scope?.part ? seasons.get(`${scope.libraryKey}:${scope.season}`) : undefined
      const anilistId = season && seasonPart(season, scope!.part)?.anilistId
      return anilistId ? [[key, anilistId] as const] : []
    })
  if (!learned(loadUserRules(file)).length) return
  await changeUserRules(
    rules => ({ ...rules, ignored_entries: { ...rules.ignored_entries, ...Object.fromEntries(learned(rules)) } }),
    file,
  )
}
