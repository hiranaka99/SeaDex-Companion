import { groupKey, samePart, seasonPart, withoutIgnores } from '../shared/season-parts.js'
import { entryKey, lastingKey } from '../shared/ids.js'
import { addToList } from '../shared/maps.js'
import { wantedParts } from '../shared/download-plan.js'
import type { ScanComparison } from './scan-comparison.js'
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
 * parts of a season; such an entry stands for each upgrade still offered to one of them. An entry whose library item no
 * result has stands for every title of its AniList entry and season (`entryKey`).
 */
export function stillOffered(
  notified: ReadonlySet<string>,
  results: readonly ResultItem[],
  ended: ScanComparison['endedBySeason'],
): Set<string> {
  const seasons = new Set(results.map(result => lastingKey(result.key)))
  // Old notification keys need the last matching result to separate the parts they named together.
  const missing = [...ended.keys()].filter(result => !seasons.has(lastingKey(result.key)))
  for (const result of missing) seasons.add(lastingKey(result.key))
  const entries = new Set([...seasons].map(entryKey))
  const kept = new Set<string>()
  const savedNames = new Map<string, string[]>()
  for (const saved of notified) {
    const own = lastingKey(saved)
    const season = seasons.has(own) ? own : entryKey(own)
    if (seasons.has(own) || entries.has(season)) addToList(savedNames, season, saved.slice(own.length + 1))
    else kept.add(saved)
  }
  for (const result of missing.length ? [...results, ...missing] : results) {
    const own = lastingKey(result.key)
    const names = new Set([own, entryKey(own)].flatMap(season => savedNames.get(season) ?? []))
    const groups = new Set([...names].flatMap(name => name.split(' + ').map(groupKey)))
    const nameOf = (key: string) => key.slice(own.length + 1)
    for (const { key, group } of offeredUpgrades(result))
      if (names.has(nameOf(key)) || names.has(nameOf(result.key)) || groups.has(group)) kept.add(key)
  }
  for (const [season, ignores] of ended)
    for (const { key, part } of offeredUpgrades(season))
      if (ignores.some(ignore => !ignore.part || samePart(ignore.part, part))) kept.delete(key)
  return kept
}
