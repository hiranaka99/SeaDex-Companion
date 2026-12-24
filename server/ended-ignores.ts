import { errorMessage } from '../shared/errors.js'
import { ignoreHolds, ignoreTargets, savedBeforeListing, type IgnoredTarget } from '../shared/ignore-targets.js'
import { seasonPart, unnamedPartName } from '../shared/season-parts.js'
import { log } from './logging.js'
import {
  endTargetIgnores,
  libraryItemKey,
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

export function reviewIgnores(
  results: readonly ResultItem[],
  rules: UserRules,
  assessed: readonly LocalItem[],
  settingsChanged: (title: LocalItem) => boolean,
): { ending: EndedIgnore[]; outdated: OutdatedIgnore[] } {
  const outdated: OutdatedIgnore[] = []
  if (!rules.ignore_targets) return { ending: [], outdated }
  const byTitle = targetIgnoresByTitle(rules)
  const seasons = new Map<string, ResultItem>()
  for (const result of results)
    if (result.library_key) seasons.set(`${result.library_key}:${result.season || 0}`, result)
  const ending = assessed.flatMap(item => {
    const libraryKey = libraryItemKey(item)
    const ignores = byTitle.get(libraryKey)
    if (!ignores) return []
    const reason = settingsChanged(item) ? 'your preferences now pick another release' : "SeaDex's target changed"
    return ignores.flatMap((ignore): EndedIgnore[] => {
      const season = seasons.get(`${libraryKey}:${ignore.season}`)
      if (!season) {
        const name = ignore.part || unnamedPartName({ season: ignore.season || null })
        return [
          {
            ignore,
            title: item.title,
            description: `${name} no longer ignored: its season is no longer in the results`,
          },
        ]
      }
      if (ignoreHolds(ignore.targets, season, ignore.part)) {
        if (savedBeforeListing(ignore.targets)) outdated.push({ ignore, current: ignoreTargets(season, ignore.part) })
        return []
      }
      const name = seasonPart(season, ignore.part)?.name ?? (ignore.part || unnamedPartName(season))
      return [{ ignore, title: item.title, season, description: `${name} no longer ignored: ${reason}` }]
    })
  })
  return { ending, outdated }
}

export async function renewIgnores(outdated: readonly OutdatedIgnore[]): Promise<void> {
  if (!outdated.length) return
  try {
    await renewTargetIgnores(outdated.map(({ ignore, current }) => ({ ...ignore, current })))
  } catch (error) {
    log('WARNING', `Ignores saved by an earlier version could not be saved again: ${errorMessage(error)}`)
  }
}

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
