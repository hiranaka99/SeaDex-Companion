import { groupKey, seasonPart, withoutIgnores } from '../shared/season-parts.js'
import { lastingKey } from '../shared/ids.js'
import { wantedParts } from '../shared/download-plan.js'
import type { ResultItem } from './types.js'

const UNSENT_REGRESSION = 'regression:'

export interface UnsentRegression {
  entry: string
  season: string
  description: string
}

/** Kept in the notified list, as no later scan finds the regression again. */
export function unsentRegression(season: string, description: string): UnsentRegression {
  return { entry: `${UNSENT_REGRESSION}${JSON.stringify([season, description])}`, season, description }
}

export function unsentRegressions(notified: ReadonlySet<string>): UnsentRegression[] {
  return [...notified].flatMap(entry => {
    if (!entry.startsWith(UNSENT_REGRESSION)) return []
    try {
      const [season, description] = JSON.parse(entry.slice(UNSENT_REGRESSION.length)) as unknown[]
      return typeof season === 'string' && typeof description === 'string' ? [{ entry, season, description }] : []
    } catch {
      return []
    }
  })
}

interface NotifiedUpgrade {
  key: string
  part: string
  group: string
}

/** Named by its AniList entry, as a label changes when AniList adds a second part to a season. */
export function wantedUpgrades(result: ResultItem): NotifiedUpgrade[] {
  return wantedParts(result).map(({ part, options }) => {
    const group = groupKey(options[0].release.releaseGroup)
    const identity = JSON.stringify([seasonPart(result, part)?.anilistId ?? part, group])
    return { key: `${lastingKey(result.key)}:${identity}`, part, group }
  })
}

/** Those of ignored parts too, so that ignoring a part and restoring it announces nothing new. */
export const offeredUpgrades = (result: ResultItem): NotifiedUpgrade[] => wantedUpgrades(withoutIgnores(result))

/**
 * The notified list without the upgrades that are gone. Up to 3.6.3 it held result keys, which name the groups of all
 * parts of a season; such an entry stands for each upgrade still offered to one of them.
 */
export function stillOffered(notified: ReadonlySet<string>, results: readonly ResultItem[]): Set<string> {
  const seasons = new Set(results.map(result => lastingKey(result.key)))
  const kept = new Set<string>()
  const savedGroups = new Map<string, Set<string>>()
  for (const entry of notified) {
    const season = lastingKey(entry)
    if (!seasons.has(season)) {
      kept.add(entry)
      continue
    }
    const groups = savedGroups.get(season) ?? new Set()
    for (const group of entry.slice(season.length + 1).split(' + ')) groups.add(groupKey(group))
    savedGroups.set(season, groups)
  }
  for (const result of results) {
    const groups = savedGroups.get(lastingKey(result.key))
    if (!groups) continue
    for (const { key, group } of offeredUpgrades(result))
      if (notified.has(key) || notified.has(result.key) || groups.has(group)) kept.add(key)
  }
  return kept
}
