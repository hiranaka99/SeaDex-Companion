import { errorMessage } from '../shared/errors.js'
import { ignoreHolds, ignoreTargets, savedByEarlierVersion, type IgnoredTarget } from '../shared/ignore-targets.js'
import { savedPart, seasonPart, unnamedPartName } from '../shared/season-parts.js'
import { log } from './logging.js'
import type { ScanComparison, SeasonComparison } from './scan-comparison.js'
import {
  endTargetIgnores,
  libraryItemKey,
  nameIgnoredEntries,
  renewTargetIgnores,
  targetIgnoresByTitle,
  type TargetIgnore,
  type UserRules,
} from './user-rules.js'
import type { LocalItem, ResultItem } from './types.js'

export interface EndedIgnore {
  ignore: TargetIgnore
  title: string
  season?: ResultItem
  description: string
}

export interface OutdatedIgnore {
  ignore: TargetIgnore
  current: IgnoredTarget[]
}

function endedReason(
  { targets, part }: TargetIgnore,
  { previous, current }: SeasonComparison,
  preferencesChanged: boolean,
): string {
  const unknown = 'its target changed'
  if (!previous || !ignoreHolds(targets, previous, part)) return unknown
  const rematched = [...targets, ...ignoreTargets(current, part)].some(
    ({ part: key }) => seasonPart(previous, key)?.anilistId !== seasonPart(current, key)?.anilistId,
  )
  if (rematched) return 'its AniList match changed'
  return preferencesChanged ? 'your preferences now pick another release' : unknown
}

export function reviewIgnores(
  comparison: ScanComparison,
  rules: UserRules,
  assessed: readonly LocalItem[],
  preferencesChanged: boolean,
): { ending: EndedIgnore[]; outdated: OutdatedIgnore[] } {
  const outdated: OutdatedIgnore[] = []
  if (!rules.ignore_targets) return { ending: [], outdated }
  const byTitle = targetIgnoresByTitle(rules)
  const seasons = new Map<string, SeasonComparison>()
  for (const season of comparison.seasons) {
    const { library_key: libraryKey, season: number } = season.current
    if (libraryKey) seasons.set(`${libraryKey}:${number || 0}`, season)
  }
  const ending = assessed.flatMap(item => {
    const libraryKey = libraryItemKey(item)
    const ignores = byTitle.get(libraryKey)
    if (!ignores) return []
    return ignores.flatMap((ignore): EndedIgnore[] => {
      const compared = seasons.get(`${libraryKey}:${ignore.season}`)
      if (!compared) {
        const name = ignore.part || unnamedPartName({ season: ignore.season || null })
        return [
          {
            ignore,
            title: item.title,
            description: `${name} no longer ignored: its season is no longer in the results`,
          },
        ]
      }
      const season = compared.current
      if (ignoreHolds(ignore.targets, season, ignore.part)) {
        const current = ignoreTargets(season, ignore.part)
        if (savedByEarlierVersion(ignore.targets, current)) outdated.push({ ignore, current })
        return []
      }
      const covered = ignore.part ? savedPart(season, ignore.part) : seasonPart(season, '')
      const name = covered?.name ?? (ignore.part || unnamedPartName(season))
      const reason = endedReason(ignore, compared, preferencesChanged)
      return [{ ignore, title: item.title, season, description: `${name} no longer ignored: ${reason}` }]
    })
  })
  return { ending, outdated }
}

async function saveAgain(change: () => Promise<void>): Promise<void> {
  try {
    await change()
  } catch (error) {
    log('WARNING', `Ignores saved by an earlier version could not be saved again: ${errorMessage(error)}`)
  }
}

export const learnIgnoredEntries = (results: readonly ResultItem[]): Promise<void> =>
  saveAgain(() => nameIgnoredEntries(results))

export const renewIgnores = (outdated: readonly OutdatedIgnore[], results: readonly ResultItem[]): Promise<void> =>
  saveAgain(async () => {
    if (outdated.length) await renewTargetIgnores(outdated.map(({ ignore, current }) => ({ ...ignore, current })))
    await nameIgnoredEntries(results)
  })

export async function endIgnores(ending: readonly EndedIgnore[]): Promise<EndedIgnore[]> {
  if (!ending.length) return []
  try {
    const keys = new Set(await endTargetIgnores(ending.map(({ ignore }) => ignore)))
    const ended = ending.filter(({ ignore }) => keys.has(ignore.ruleKey))
    for (const { title, description } of ended) log('INFO', `${title}: ${description}`)
    return ended
  } catch (error) {
    log('WARNING', `Ignores whose targets changed could not be ended: ${errorMessage(error)}`)
    return []
  }
}
