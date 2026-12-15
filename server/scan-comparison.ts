import { sourceKeyOf } from '../shared/arr-instances.js'
import { mismatchedGroups } from '../shared/release-ownership.js'
import { describeRegression, describeReleaseChanges } from '../shared/release-changes.js'
import type { ReleaseChangeDetail, ResultItem } from '../shared/contracts.js'
import { groupKey, preferencesBlockAPart, sameGroup, unavailableParts } from '../shared/season-parts.js'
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
  options: { settingsChanged?: boolean } = {},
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
    if (!old) return { current: result, previous: null, releaseChanges: [], regression: null, endedIgnores: [] }
    matched.add(old)
    return {
      current: result,
      previous: old,
      releaseChanges: describeReleaseChanges(old, result),
      regression: baseline ? null : describeRegression(old, result),
      endedIgnores: [],
    }
  })
  return comparisonOf(
    baseline,
    firstScan,
    seasons,
    previous.filter(result => !matched.has(result)),
  )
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

function releaseGroupSet(result: ResultItem): Set<string> {
  return new Set(result.releases.map(release => groupKey(release.releaseGroup)).filter(Boolean))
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
  const hasReleases = current.releases.length > 0
  const before = seasonStatus(previous)
  if (before.history === 'missing' && hasReleases)
    details.push(before.unavailable === 'not_listed' ? 'Now listed on seadex.moe' : 'Releases now available on SeaDex')
  const fromBest = (previous.best_group || '').trim()
  const toBest = (current.best_group || '').trim()
  if (toBest && toBest !== fromBest)
    details.push(fromBest ? `Best release changed: ${fromBest} → ${toBest}` : `New best release: ${toBest}`)
  const fromQuality = bestQualitySummary(previous)
  const toQuality = bestQualitySummary(current)
  if (fromQuality && toQuality && toQuality !== fromQuality)
    details.push(`Quality changed: ${fromQuality} → ${toQuality}`)
  const previousGroups = releaseGroupSet(previous)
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
  if ((previous.notes || '').trim() !== (current.notes || '').trim()) details.push('seadex.moe notes updated')
  const mismatched = (result: ResultItem) => mismatchedGroups(result).sort()
  const nowMismatched = mismatched(current).filter(group => !mismatched(previous).includes(group))
  if (nowMismatched.length) details.push(`Your ${nowMismatched.join(', ')} files differ from the listed release`)
  if (!preferencesBlockAPart(previous) && preferencesBlockAPart(current))
    details.push('No listed release fits your release preferences')
  if (!details.length) details.push(...describeReleaseChanges(previous, current).map(change => change.description))
  return details.slice(0, 6)
}
