import { errorMessage } from '../shared/errors.js'
import { ignoreHolds, ignoreTargets, savedByEarlierVersion, type IgnoredTarget } from '../shared/ignore-targets.js'
import { savedPart, seasonPart, unnamedPartName } from '../shared/season-parts.js'
import { log } from './logging.js'
import { resultIdentity, type ScanComparison, type SeasonComparison } from './scan-comparison.js'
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
  previous?: ResultItem | null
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
  const next = ignoreTargets(current, part)
  const rematched = [...targets, ...next].some(
    ({ part: key }) => savedPart(previous, key)?.anilistId !== savedPart(current, key)?.anilistId,
  )
  if (rematched) return 'its AniList match changed'
  if (!preferencesChanged) return unknown
  return next.length ? 'your preferences now pick another release' : 'your release preferences changed'
}

export function reviewIgnores(
  comparison: ScanComparison,
  rules: UserRules,
  assessed: readonly LocalItem[],
  preferencesChanged: (libraryKey: string) => boolean,
): { ending: EndedIgnore[]; outdated: OutdatedIgnore[] } {
  const outdated: OutdatedIgnore[] = []
  if (!rules.ignore_targets) return { ending: [], outdated }
  const byTitle = targetIgnoresByTitle(rules)
  const removed = new Map(comparison.removed.map(season => [resultIdentity(season), season]))
  const seasons = new Map(comparison.seasons.map(season => [resultIdentity(season.current), season]))
  const ending = assessed.flatMap(item => {
    const libraryKey = libraryItemKey(item)
    const ignores = byTitle.get(libraryKey)
    if (!ignores) return []
    return ignores.flatMap((ignore): EndedIgnore[] => {
      const identity = `${libraryKey}:${ignore.season}`
      const compared = seasons.get(identity)
      if (!compared) {
        const name = ignore.part || unnamedPartName({ season: ignore.season || null })
        return [
          {
            ignore,
            title: item.title,
            previous: removed.get(identity),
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
      const reason = endedReason(ignore, compared, preferencesChanged(libraryKey))
      return [
        {
          ignore,
          title: item.title,
          season,
          previous: compared.previous,
          description: `${name} no longer ignored: ${reason}`,
        },
      ]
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
