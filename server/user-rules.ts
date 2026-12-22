import { isRecord } from '../shared/guards.js'
import { addToList } from '../shared/maps.js'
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
  exclusions: string[]
  ignore_targets?: Record<string, IgnoredTarget[]>
}

export type StoredIgnore = { kind: 'always' } | { kind: 'until_targets_change'; targets: IgnoredTarget[] }

const EMPTY_USER_RULES: UserRules = { mappings: {}, exclusions: [] }

const rulesFiles = stampedFile(parseUserRules)

/** The rules are shared between callers, who must not modify them: a change is saved with `saveUserRules`. */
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

function keptIgnoreTargets(
  exclusions: readonly string[],
  targets: Record<string, IgnoredTarget[]> | undefined,
): Record<string, IgnoredTarget[]> | undefined {
  if (!targets) return undefined
  const ruleKeys = new Set(exclusions)
  const kept = Object.entries(targets).filter(([key, value]) => ruleKeys.has(key) && value.length)
  return kept.length ? Object.fromEntries(kept) : undefined
}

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

export interface TargetIgnore {
  ruleKey: string
  season: number
  part: string
  targets: IgnoredTarget[]
}

export function targetIgnoresByTitle(rules: UserRules): Map<string, TargetIgnore[]> {
  const byTitle = new Map<string, TargetIgnore[]>()
  const targets = rules.ignore_targets ?? {}
  const active = ignoreRuleSet(rules)
  for (const ruleKey of Object.keys(targets).sort()) {
    if (!active.has(ruleKey)) continue
    const scope = /^([^:]+:[^:]+):(\d+):(.+)$/.exec(ruleKey)
    if (!scope) continue
    const [, libraryKey, season, part] = scope
    addToList(byTitle, libraryKey, {
      ruleKey,
      season: Number(season),
      part: part === '*' ? '' : part,
      targets: targets[ruleKey],
    })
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
  const kind = (label: string) => ignoreRuleOf(rules, result.library_key!, result.season, label)?.kind ?? null
  return [kind(''), ...(result.parts || []).map(part => kind(part.label))]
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
