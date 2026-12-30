import { sourceKeyOf } from '../shared/arr-instances.js'
import { NEWLY_ADDED } from '../shared/release-changes.js'
import { mismatchedGroups } from '../shared/release-ownership.js'
import type { ReleaseChangeDetail, ResultItem } from '../shared/contracts.js'
import {
  groupKey,
  isUnmatched,
  preferencesBlockAPart,
  relabelledParts,
  seasonAnilistIds,
  seasonPart,
  seasonParts,
} from '../shared/season-parts.js'
import { addToList } from '../shared/maps.js'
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
  /** The removed season this one was added again for, where a scan had already read it before that one was removed. */
  replaces: ResultItem | null
  rematchedByHand: boolean
  releaseChanges: ReleaseChangeDetail[]
  newBest: string[]
  libraryChanges: string[]
  regression: ReleaseChangeDetail | null
  endedIgnores: { part: string; description: string }[]
  baseline: boolean
}

export interface ComparedSettings {
  settingsChanged?: boolean
  publicOnly?: boolean
}

export interface ScanComparison {
  firstScan: boolean
  seasons: SeasonComparison[]
  removed: ResultItem[]
  endedBySeason: ReadonlyMap<ResultItem, SeasonComparison['endedIgnores']>
  seasonOf(current: ResultItem): SeasonComparison | undefined
}

export function resultIdentity(result: ResultItem): string {
  return `${result.library_key}:${result.season || 0}`
}

function titleIdentity(result: ResultItem): string {
  return `${sourceKeyOf(result)}:${titleKey(result.title || 'unknown')}:${result.season || 0}`
}

const entriesOf = (season: ResultItem): string => [...new Set(seasonAnilistIds(season))].sort((a, b) => a - b).join(',')

/** Null where the user's choice is unknown, in results saved by 3.8.0 or earlier. */
function chosenMatch(season: ResultItem): string | null {
  if (season.manual_match) return season.manual_match.join(',')
  return season.mapping_override || season.season_mapping_override ? null : ''
}

function rematchedByHand(previous: ResultItem, current: ResultItem): boolean {
  const [before, after] = [previous, current].map(chosenMatch)
  return (
    before !== null &&
    after !== null &&
    before !== after &&
    !isUnmatched(previous) &&
    !isUnmatched(current) &&
    entriesOf(previous) !== entriesOf(current)
  )
}

/** Two titles can share a name, so the AniList entries must agree too. */
function readdedSeasons(seasons: readonly SeasonComparison[], removed: readonly ResultItem[]): SeasonComparison[] {
  if (!removed.length) return [...seasons]
  const identity = (season: ResultItem) => `${titleIdentity(season)}:${entriesOf(season)}`
  const byIdentity = (results: readonly ResultItem[]) => {
    const found = new Map<string, ResultItem[]>()
    for (const result of results) if (!isUnmatched(result)) addToList(found, identity(result), result)
    return found
  }
  const gone = byIdentity(removed)
  const present = byIdentity(seasons.map(({ current }) => current))
  return seasons.map(season => {
    if (isUnmatched(season.current)) return season
    const key = identity(season.current)
    const candidates = gone.get(key)
    return candidates?.length === 1 && present.get(key)?.length === 1 ? { ...season, replaces: candidates[0] } : season
  })
}

/**
 * A previous season whose own item is gone also matches by source, title and season: a title re-added to Sonarr or
 * Radarr gets a new item ID. A baseline (`settingsChanged`) finds no regressions.
 */
export function compareScans(
  previous: ResultItem[],
  current: ResultItem[],
  { settingsChanged = false, publicOnly = false }: ComparedSettings = {},
): ScanComparison {
  const firstScan = previous.length === 0
  const baseline = firstScan || settingsChanged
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
    const found = byKey.get(resultIdentity(result))?.shift() || byTitle.get(titleIdentity(result))?.shift()
    if (!found)
      return {
        current: result,
        previous: null,
        replaces: null,
        rematchedByHand: false,
        releaseChanges: [],
        newBest: [],
        libraryChanges: [NEWLY_ADDED],
        regression: null,
        endedIgnores: [],
        baseline,
      }
    matched.add(found)
    const old = relabelledParts(found, result)
    const rematched = rematchedByHand(old, result)
    const { changes: releaseChanges, newBest } = rematched
      ? { changes: [], newBest: [] }
      : listingChanges(old, result, { publicOnly, settingsChanged })
    return {
      current: result,
      previous: found,
      replaces: null,
      rematchedByHand: rematched,
      releaseChanges,
      newBest,
      libraryChanges: describeLibraryChanges(old, result),
      regression: baseline || rematched ? null : describeRegression(old, result, releaseChanges),
      endedIgnores: [],
      baseline,
    }
  })
  const removed = previous.filter(result => !matched.has(result))
  return comparisonOf(firstScan, readdedSeasons(seasons, removed), removed)
}

function comparisonOf(
  firstScan: boolean,
  seasons: SeasonComparison[],
  removed: ResultItem[],
  endedBySeason: ScanComparison['endedBySeason'] = new Map(),
): ScanComparison {
  const byCurrent = new Map(seasons.map(season => [resultIdentity(season.current), season]))
  return { firstScan, seasons, removed, endedBySeason, seasonOf: result => byCurrent.get(resultIdentity(result)) }
}

export function withEndedIgnores(
  comparison: ScanComparison,
  ended: readonly (Pick<EndedIgnore, 'season' | 'previous' | 'description'> & {
    ignore: Pick<EndedIgnore['ignore'], 'part'>
  })[],
): ScanComparison {
  const endedIn = new Map<ResultItem, SeasonComparison['endedIgnores']>()
  for (const { season, previous, description, ignore } of ended) {
    const detail = { part: ignore.part, description }
    if (season) addToList(endedIn, season, detail)
    if (previous && previous !== season) addToList(endedIn, previous, detail)
  }
  if (!endedIn.size) return comparison
  const seasons = comparison.seasons.map(season =>
    endedIn.has(season.current) ? { ...season, endedIgnores: endedIn.get(season.current)! } : season,
  )
  return comparisonOf(comparison.firstScan, seasons, comparison.removed, endedIn)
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
