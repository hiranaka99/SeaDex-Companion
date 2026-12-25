import { sourceKeyOf } from '../shared/arr-instances.js'
import { NEWLY_ADDED } from '../shared/release-changes.js'
import { mismatchedGroups } from '../shared/release-ownership.js'
import type { ReleaseChangeDetail, ResultItem } from '../shared/contracts.js'
import { groupKey, preferencesBlockAPart, relabelledParts, seasonPart, seasonParts } from '../shared/season-parts.js'
import { seasonStatusWithoutIgnores, upgradeAvailable } from '../shared/season-status.js'
import type { EndedIgnore } from './ended-ignores.js'
import { listingChanges } from './seadex-listing.js'

/** Only Latin, Greek and Cyrillic accents are dropped: other marks, such as Japanese voicing, tell titles apart. */
const titleKey = (title: string): string =>
  title
    .normalize('NFD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]|[^\p{L}\p{N}\p{M}]/gu, '') || title

export interface SeasonComparison {
  current: ResultItem
  previous: ResultItem | null
  releaseChanges: ReleaseChangeDetail[]
  newBest: string[]
  libraryChanges: string[]
  regression: ReleaseChangeDetail | null
  endedIgnores: { part: string; description: string }[]
  baseline: boolean
}

/** Read per season, as an instance the last scan could not reach may hold results judged under earlier settings. */
export interface ComparedSettings {
  settingsChanged?: boolean
  publicOnly?: boolean
}

export interface ScanComparison {
  firstScan: boolean
  seasons: SeasonComparison[]
  removed: ResultItem[]
  seasonOf(current: ResultItem): SeasonComparison | undefined
}

export function resultIdentity(result: ResultItem): string {
  const base = result.library_key || `${sourceKeyOf(result)}:${result.group_id ?? result.anilist_id ?? result.title}`
  return `${base}:${result.season || 0}`
}

function titleIdentity(result: ResultItem): string {
  return `${sourceKeyOf(result)}:${titleKey(result.title || 'unknown')}:${result.season || 0}`
}

/**
 * A previous season whose own item is gone also matches by source, title and season: a title re-added to Sonarr or
 * Radarr gets a new item ID. A baseline (`settingsChanged`) finds no regressions.
 */
export function compareScans(
  previous: ResultItem[],
  current: ResultItem[],
  settings: ComparedSettings | ((season: ResultItem) => ComparedSettings) = {},
): ScanComparison {
  const firstScan = previous.length === 0
  const byKey = new Map<string, ResultItem[]>()
  for (const result of previous)
    byKey.set(resultIdentity(result), [...(byKey.get(resultIdentity(result)) || []), result])
  const currentKeys = new Set(current.map(resultIdentity))
  const byTitle = new Map<string, ResultItem[]>()
  for (const [key, results] of byKey) {
    if (currentKeys.has(key)) continue
    for (const result of results)
      byTitle.set(titleIdentity(result), [...(byTitle.get(titleIdentity(result)) || []), result])
  }
  const matched = new Set<ResultItem>()
  const seasons = current.map((result): SeasonComparison => {
    const { settingsChanged = false, publicOnly = false } = typeof settings === 'function' ? settings(result) : settings
    const baseline = firstScan || settingsChanged
    const found = byKey.get(resultIdentity(result))?.shift() || byTitle.get(titleIdentity(result))?.shift()
    if (!found)
      return {
        current: result,
        previous: null,
        releaseChanges: [],
        newBest: [],
        libraryChanges: [NEWLY_ADDED],
        regression: null,
        endedIgnores: [],
        baseline,
      }
    matched.add(found)
    const old = relabelledParts(found, result)
    const { changes: releaseChanges, newBest } = listingChanges(old, result, { publicOnly, settingsChanged })
    return {
      current: result,
      previous: old,
      releaseChanges,
      newBest,
      libraryChanges: describeLibraryChanges(old, result),
      regression: baseline ? null : describeRegression(old, result, releaseChanges),
      endedIgnores: [],
      baseline,
    }
  })
  return comparisonOf(
    firstScan,
    seasons,
    previous.filter(result => !matched.has(result)),
  )
}

function comparisonOf(firstScan: boolean, seasons: SeasonComparison[], removed: ResultItem[]): ScanComparison {
  const byCurrent = new Map(seasons.map(season => [resultIdentity(season.current), season]))
  return { firstScan, seasons, removed, seasonOf: result => byCurrent.get(resultIdentity(result)) }
}

export function withEndedIgnores(
  comparison: ScanComparison,
  ended: readonly (Pick<EndedIgnore, 'season' | 'description'> & { ignore: Pick<EndedIgnore['ignore'], 'part'> })[],
): ScanComparison {
  const endedIn = new Map<ResultItem, SeasonComparison['endedIgnores']>()
  for (const { season, description, ignore } of ended)
    if (season) endedIn.set(season, [...(endedIn.get(season) ?? []), { part: ignore.part, description }])
  if (!endedIn.size) return comparison
  const seasons = comparison.seasons.map(season =>
    endedIn.has(season.current) ? { ...season, endedIgnores: endedIn.get(season.current)! } : season,
  )
  return comparisonOf(comparison.firstScan, seasons, comparison.removed)
}

/** A changed SeaDex listing is never a regression: the cause is in the library. */
function describeRegression(
  previous: ResultItem,
  current: ResultItem,
  releaseChanges: readonly ReleaseChangeDetail[],
): ReleaseChangeDetail | null {
  if (seasonStatusWithoutIgnores(previous).kind !== 'best') return null
  const unsettled = seasonParts(previous).some(part => part.settled && seasonPart(current, part.key)?.settled === false)
  if (!unsettled && !upgradeAvailable(current)) return null
  if (releaseChanges.some(change => !change.note_change)) return null
  const before = heldGroups(previous)
  const after = heldGroups(current)
  const renamed = before.map(groupKey).join(', ') !== after.map(groupKey).join(', ')
  if (!renamed && (previous.local_size || 0) === (current.local_size || 0)) return null
  return {
    kind: 'regression',
    description: renamed
      ? `Your files changed: ${before.join(', ') || 'none'} → ${after.join(', ') || 'none'}`
      : 'Your files changed and no longer match the best release',
  }
}

function heldGroups(season: ResultItem): string[] {
  const groups = new Map(season.have.map(group => group.trim()).map(group => [groupKey(group), group]))
  groups.delete('')
  return [...groups.values()].sort((left, right) => left.localeCompare(right))
}

function describeLibraryChanges(previous: ResultItem, current: ResultItem): string[] {
  const known = new Set(mismatchedGroups(previous).map(groupKey))
  const mismatched = mismatchedGroups(current)
    .filter(group => !known.has(groupKey(group)))
    .sort()
  return [
    ...(mismatched.length ? [`Your ${mismatched.join(', ')} files differ from the listed release`] : []),
    ...(!preferencesBlockAPart(previous) && preferencesBlockAPart(current)
      ? ['No listed release fits your release preferences']
      : []),
  ]
}
