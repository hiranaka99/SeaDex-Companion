import { errorMessage } from '../shared/errors.js'
import { ignoreTargets, sameIgnoreTargets } from '../shared/ignore-targets.js'
import { seasonPart, unnamedPartName } from '../shared/season-parts.js'
import { log } from './logging.js'
import {
  endTargetIgnores,
  libraryItemKey,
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

export function ignoresToEnd(
  results: readonly ResultItem[],
  rules: UserRules,
  assessed: readonly LocalItem[],
  settingsChanged: boolean,
): EndedIgnore[] {
  if (!rules.ignore_targets) return []
  const byTitle = targetIgnoresByTitle(rules)
  const reason = settingsChanged ? 'your preferences now pick another release' : "SeaDex's target changed"
  const seasons = new Map<string, ResultItem>()
  for (const result of results)
    if (result.library_key) seasons.set(`${result.library_key}:${result.season || 0}`, result)
  return assessed.flatMap(item => {
    const libraryKey = libraryItemKey(item)
    const ignores = byTitle.get(libraryKey)
    if (!ignores) return []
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
      if (sameIgnoreTargets(ignore.targets, ignoreTargets(season, ignore.part))) return []
      const name = seasonPart(season, ignore.part)?.name ?? (ignore.part || unnamedPartName(season))
      return [{ ignore, title: item.title, season, description: `${name} no longer ignored: ${reason}` }]
    })
  })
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
