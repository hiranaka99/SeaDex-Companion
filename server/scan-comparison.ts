import { sourceKeyOf } from '../shared/arr-instances.js'
import { isDownloadable } from '../shared/download-plan.js'
import { mismatchedGroups } from '../shared/release-ownership.js'
import { listedHashes } from '../shared/releases.js'
import { describeRegression, describeReleaseChanges, noteChanges } from '../shared/release-changes.js'
import type { Release, ReleaseChangeDetail, ResultItem } from '../shared/contracts.js'
import {
  groupKey,
  isUnmatched,
  preferencesBlockAPart,
  sameGroup,
  seasonPart,
  seasonParts,
  unavailableParts,
  withPartOutcomes,
} from '../shared/season-parts.js'
import { seasonStatus } from '../shared/season-status.js'
import type { EndedIgnore } from './ended-ignores.js'

const titleKey = (title: string): string =>
  title
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^a-z0-9]+/g, '')

export interface SeasonComparison {
  current: ResultItem
  previous: ResultItem | null
  releaseChanges: ReleaseChangeDetail[]
  regression: ReleaseChangeDetail | null
  endedIgnores: string[]
  /** Both seasons as SeaDex lists them, without what only the library's own files add. */
  listed: { previous: ResultItem | null; current: ResultItem }
}

export interface ScanComparison {
  baseline: boolean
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
 * Radarr gets a new item ID. A baseline scan (`settingsChanged`) finds no regressions.
 */
export function compareScans(
  previous: ResultItem[],
  current: ResultItem[],
  options: { settingsChanged?: boolean; publicOnly?: boolean } = {},
): ScanComparison {
  const firstScan = previous.length === 0
  const baseline = firstScan || options.settingsChanged === true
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
    const old = byKey.get(resultIdentity(result))?.shift() || byTitle.get(titleIdentity(result))?.shift()
    if (!old)
      return {
        current: result,
        previous: null,
        releaseChanges: [],
        regression: null,
        endedIgnores: [],
        listed: { previous: null, current: result },
      }
    matched.add(old)
    const listed = listedSeasons(old, result, options.publicOnly === true)
    const releaseChanges = describeReleaseChanges(listed.previous, listed.current)
    return {
      current: result,
      previous: old,
      releaseChanges,
      regression: baseline ? null : describeRegression(old, result, releaseChanges),
      endedIgnores: [],
      listed,
    }
  })
  return comparisonOf(
    baseline,
    firstScan,
    seasons,
    previous.filter(result => !matched.has(result)),
  )
}

function listedSeasons(previous: ResultItem, current: ResultItem, publicOnly: boolean) {
  if (isUnmatched(previous) || isUnmatched(current)) return { previous, current }
  const [before, after] = publicOnly ? [previous, current].map(withPublicReleases) : [previous, current]
  return { previous: withoutHeldOutcome(before, after), current: withoutHeldOutcome(after, before) }
}

/** A part the preferences rule out counts as listed while the library settles it, though SeaDex offers no more. */
const withoutHeldOutcome = (season: ResultItem, other: ResultItem): ResultItem =>
  withListedBest(
    season,
    withPartOutcomes(season, part =>
      part.settled &&
      !part.releases.some(({ release }) => release.target) &&
      seasonPart(other, part.key)?.outcome === 'outside_preferences'
        ? 'outside_preferences'
        : part.outcome,
    ),
  )

/** Public-tracker mode lists a private release only while the library holds it, so it says nothing about SeaDex. */
function withPublicReleases(season: ResultItem): ResultItem {
  const isPublic = (release: Release) => isDownloadable({ info_hashes: listedHashes(release) })
  if (season.releases.every(isPublic)) return season
  const read = withPartOutcomes(season, part =>
    part.releases.length && !part.releases.some(({ release }) => isPublic(release)) ? 'private_only' : part.outcome,
  )
  return withListedBest(season, { ...read, releases: season.releases.filter(isPublic) })
}

function withListedBest(season: ResultItem, listed: ResultItem): ResultItem {
  if (listed === season) return season
  const groups = releaseGroupSet(
    seasonParts(listed).flatMap(part => (part.outcome === 'listed' ? part.releases.map(({ release }) => release) : [])),
  )
  const best = season.best_group?.split(' + ').filter(group => groups.has(groupKey(group)))
  return { ...listed, best_group: best?.join(' + ') || null }
}

function comparisonOf(
  baseline: boolean,
  firstScan: boolean,
  seasons: SeasonComparison[],
  removed: ResultItem[],
): ScanComparison {
  const byCurrent = new Map(seasons.map(season => [resultIdentity(season.current), season]))
  return { baseline, firstScan, seasons, removed, seasonOf: result => byCurrent.get(resultIdentity(result)) }
}

export function withEndedIgnores(
  comparison: ScanComparison,
  ended: readonly Pick<EndedIgnore, 'season' | 'description'>[],
): ScanComparison {
  const lines = new Map<ResultItem, string[]>()
  for (const { season, description } of ended)
    if (season) lines.set(season, [...(lines.get(season) ?? []), description])
  if (!lines.size) return comparison
  const seasons = comparison.seasons.map(season =>
    lines.has(season.current) ? { ...season, endedIgnores: lines.get(season.current)! } : season,
  )
  return comparisonOf(comparison.baseline, comparison.firstScan, seasons, comparison.removed)
}

function releaseGroupSet(releases: readonly { releaseGroup: string }[]): Set<string> {
  return new Set(releases.map(release => groupKey(release.releaseGroup)).filter(Boolean))
}

function bestQualitySummary(result: ResultItem): string {
  const qualities = result.releases
    .filter(release => release.kind === 'best')
    .map(release => release.quality.trim())
    .filter(Boolean)
  return [...new Set(qualities)].join(' / ')
}

function unavailableNames(result: ResultItem): Set<string> {
  return new Set(unavailableParts(result).map(part => part.name))
}

export function describeResultChange(previous: ResultItem | null, current: ResultItem): string[] {
  if (!previous) return ['Newly added to your library']
  const details: string[] = []
  const before = seasonStatus(previous)
  const nowListed = previous.releases.length
    ? seasonParts(current).some(part => part.outcome === 'listed')
    : current.releases.length > 0
  if (before.history === 'missing' && nowListed)
    details.push(before.unavailable === 'not_listed' ? 'Now listed on seadex.moe' : 'Releases now available on SeaDex')
  const fromBest = (previous.best_group || '').trim()
  const toBest = (current.best_group || '').trim()
  if (toBest && toBest !== fromBest)
    details.push(fromBest ? `Best release changed: ${fromBest} → ${toBest}` : `New best release: ${toBest}`)
  const fromQuality = bestQualitySummary(previous)
  const toQuality = bestQualitySummary(current)
  if (fromQuality && toQuality && toQuality !== fromQuality)
    details.push(`Quality changed: ${fromQuality} → ${toQuality}`)
  const previousGroups = releaseGroupSet(previous.releases)
  const newAlternatives: string[] = []
  for (const release of current.releases) {
    if (release.kind !== 'alt') continue
    const group = release.releaseGroup.trim()
    if (!group || previousGroups.has(groupKey(group)) || sameGroup(group, toBest)) continue
    if (!newAlternatives.some(existing => sameGroup(existing, group))) newAlternatives.push(group)
  }
  if (newAlternatives.length) {
    const heading = newAlternatives.length === 1 ? 'New alternative' : `New alternatives (${newAlternatives.length})`
    details.push(`${heading}: ${newAlternatives.slice(0, 3).join(', ')}${newAlternatives.length > 3 ? '…' : ''}`)
  }
  const previousUnavailable = unavailableNames(previous)
  const currentUnavailable = unavailableNames(current)
  for (const label of previousUnavailable) if (!currentUnavailable.has(label)) details.push(`${label} now covered`)
  for (const label of currentUnavailable)
    if (!previousUnavailable.has(label)) details.push(`${label} no longer available on SeaDex`)
  if (noteChanges(previous, current).length) details.push('seadex.moe notes updated')
  const mismatched = (result: ResultItem) => mismatchedGroups(result).sort()
  const nowMismatched = mismatched(current).filter(group => !mismatched(previous).includes(group))
  if (nowMismatched.length) details.push(`Your ${nowMismatched.join(', ')} files differ from the listed release`)
  if (!preferencesBlockAPart(previous) && preferencesBlockAPart(current))
    details.push('No listed release fits your release preferences')
  if (!details.length) details.push(...describeReleaseChanges(previous, current).map(change => change.description))
  return details.slice(0, 6)
}
