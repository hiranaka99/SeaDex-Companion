import { groupKey } from '../shared/season-parts.js'
import type {
  ChainEntry,
  ResultItem,
  LocalItem,
  ReleaseCandidate,
  ReleasePreferences,
  SeaDexEntry,
  ScopedCandidate,
} from './types.js'
import type { PartRecord, TrackerMode } from '../shared/contracts.js'
import { heldEpisodes, seasonHoldings } from './part-ownership.js'
import { pickPart, type PickedPart, type SeasonPick } from './part-pick.js'
import { scopeTitle } from './season-scope.js'
import { seadexPartListing } from './seadex-listing.js'
import { layoutSeasons, type SeasonLayout, type SeasonMatch } from './season-layout.js'
import { isDownloadable } from '../shared/download-plan.js'
import { normalizeInfoHash } from '../shared/ids.js'
import { sourceKeyOf } from '../shared/arr-instances.js'
import { DEFAULT_RELEASE_PREFERENCES, DEFAULT_TRACKER_MODE } from '../shared/settings.js'

export interface AssessmentSettings {
  preferences: ReleasePreferences
  verify: boolean
  trackers: TrackerMode
  coveredTrackers?: readonly string[]
}

export const DEFAULT_ASSESSMENT: AssessmentSettings = {
  preferences: DEFAULT_RELEASE_PREFERENCES,
  verify: true,
  trackers: DEFAULT_TRACKER_MODE,
}

export interface TitleAssessment {
  item: LocalItem
  chain: ChainEntry[]
  matches?: ReadonlyMap<number, SeasonMatch>
  catalog: Map<number, SeaDexEntry>
  settings?: AssessmentSettings
  libraryKey: string
  mappingId?: number
  arrUrl: string | null
  groupId?: number | null
}

interface TitleContext extends Omit<TitleAssessment, 'matches' | 'settings' | 'groupId'> {
  settings: AssessmentSettings
  groupId: number | null
}

export function assessTitle(title: TitleAssessment): ResultItem[] {
  return assessTitleWithScopes(title).results
}

export function assessTitleWithScopes({ matches, settings = DEFAULT_ASSESSMENT, groupId, ...title }: TitleAssessment) {
  const { episodes, seasons } = layoutSeasons({ item: title.item, chain: title.chain, matches })
  const context: TitleContext = {
    ...title,
    settings,
    groupId: groupId === undefined ? (title.chain[0]?.id ?? null) : groupId,
  }
  const scopes = scopeTitle({ item: title.item, catalog: title.catalog, episodes, seasons })
  const results = seasons.map(laid => assessSeason(laid, context, scopes.get(laid) || []))
  return { results, seasons, scopes }
}

function assessSeason(
  laid: SeasonLayout,
  { item, chain, catalog, libraryKey, mappingId, arrUrl, groupId, settings }: TitleContext,
  scopes: (ScopedCandidate | null)[][],
): ResultItem {
  const { season, entry, match, split } = laid
  const local = item.seasons[season]
  const localGroups: string[] = local.groups
  const source = sourceKeyOf(item)
  const instance = item.instance
    ? { instance: item.instance, ...(item.instance_name ? { instance_name: item.instance_name } : {}) }
    : {}
  const sceneTitles = [
    ...new Set(
      (item.alternate_titles || [])
        .filter(alternate => alternate.season === null || alternate.season === season)
        .map(alternate => alternate.title)
        .filter(title => title.toLowerCase() !== item.title.toLowerCase()),
    ),
  ].slice(0, 10)
  const searchTitles = sceneTitles.length ? { search_titles: sceneTitles } : {}
  const missingEpisodes =
    local.missing_episode_count === undefined ? {} : { missing_episode_count: local.missing_episode_count }
  const byGroup = heldEpisodes(local)
  const held = Object.keys(byGroup).length ? { held_episodes: byGroup } : {}
  if (!entry) {
    return {
      key: `${source}:item${item.id}:${season}:missing`,
      ...searchTitles,
      group_id: groupId,
      arr: item.arr,
      ...instance,
      title: item.title,
      season,
      library_key: libraryKey,
      mapping_override: Boolean(mappingId),
      season_mapping_override: Boolean(match),
      ...(match ? { season_mapping_ids: match.ids } : {}),
      status: 'missing',
      match_status: 'unmatched',
      upgrade_available: false,
      precise_part_ownership: false,
      ...held,
      have: [...localGroups].sort(),
      local_size: local.size || 0,
      ...missingEpisodes,
      best_group: null,
      best_size: 0,
      releases: [],
      url: null,
      notes: 'No AniList season match was found. Review the title mapping before downloading.',
      image: chain[0]?.cover || null,
      banner: chain[0]?.banner || null,
      anilist_id: null,
      arr_url: arrUrl,
    }
  }
  const alid = entry.id
  const { parts } = laid
  const { holdings, precise } = seasonHoldings(local, parts)
  const common: Omit<ResultItem, 'key' | 'status' | 'best_group' | 'best_size' | 'releases'> = {
    group_id: groupId,
    arr: item.arr,
    ...instance,
    title: item.title,
    ...searchTitles,
    season,
    ...(split?.seasons.length ? { split_seasons: split.seasons } : {}),
    ...(laid.laterPartAnnounced ? { later_part_announced: true } : {}),
    have: [...localGroups].sort(),
    match_status: 'matched',
    upgrade_available: false,
    ...missingEpisodes,
    library_key: libraryKey,
    mapping_override: Boolean(mappingId),
    season_mapping_override: Boolean(match),
    precise_part_ownership: precise,
    ...held,
    local_size: local.size || 0,
    url: null,
    notes: null,
    image: entry.cover || null,
    banner: entry.banner || null,
    anilist_id: alid,
    arr_url: arrUrl,
  }
  const seasonPick: SeasonPick = { season, settings }
  const picks = parts.map((part, index) =>
    pickPart(
      {
        label: part.label,
        entry: catalog.get(part.id),
        candidates: (scopes[index] || []).flatMap(listed => (listed ? [listed] : [])),
        holdings: holdings[index],
      },
      seasonPick,
    ),
  )
  const picked = picks.filter((pick): pick is PickedPart => pick.picked)
  const partRecords: PartRecord[] = parts.map((part, index) => {
    const pick = picks[index]
    const held = holdings[index]
    const notes = pick.picked ? pick.notes : undefined
    return {
      label: part.label || '',
      anilist_id: part.id,
      ...(pick.url ? { url: pick.url } : {}),
      outcome: pick.outcome,
      settled: pick.picked && pick.settled,
      holders: held.named,
      partial_holders: held.partial,
      ...(pick.picked && pick.uncoveredEpisodes.length ? { uncovered_episodes: pick.uncoveredEpisodes } : {}),
      ...(part.episodeNumbers?.length ? { sonarr_episodes: part.episodeNumbers } : {}),
      local_size: held.size,
      ...(notes ? { notes } : {}),
      seadex_listing: seadexPartListing(catalog.get(part.id)),
      ignored: false,
    }
  })
  const seadexUrl = picks.map(pick => pick.url).find(Boolean)
  if (seadexUrl) {
    common.url = seadexUrl
    const notes = [...new Set(picked.map(pick => pick.notes).filter(Boolean))]
    common.notes = notes.length ? notes.join('\n') : '-'
  }
  const unlistedStatus = () => (picks.some(pick => pick.outcome === 'not_listed') ? 'missing' : 'uncovered')
  if (!picked.length) {
    const status = unlistedStatus()
    return {
      ...common,
      key: `${source}:${alid}:${season}:${status}`,
      status,
      parts: partRecords,
      best_group: null,
      best_size: 0,
      releases: [],
    }
  }
  common.parts = partRecords
  const active = picked.filter(pick => pick.outcome === 'listed')
  if (!active.length) {
    const status = unlistedStatus()
    return {
      ...common,
      key: `${source}:${alid}:${season}:${status}`,
      status,
      best_group: null,
      best_size: 0,
      releases: picked.flatMap(pick => pick.rows()),
    }
  }
  const partiallyResolved = picks.some(pick => pick.outcome !== 'listed' || pick.uncoveredEpisodes.length > 0)
  const bestGroups = [...new Set(active.map(pick => pick.target.releaseGroup))]
  let bestGroup = bestGroups.join(' + ')
  let bestSize = active.reduce((sum, pick) => sum + (pick.target.size || 0), 0)
  let ownsAllBest = picked.every(pick => pick.outcome === 'outside_preferences' || pick.settled)
  const activeOwned = active.map(pick => pick.heldGroups)
  const commonOwnedGroups = [...activeOwned[0]].filter(group => activeOwned.every(groups => groups.has(group)))
  const commonBest = commonBestRelease(active, new Set(commonOwnedGroups), settings.preferences.strict)
  if (commonBest) {
    bestGroup = commonBest.releaseGroup
    bestSize = batchSize(active, commonBest)
    ownsAllBest = true
  }
  const sharedBatch = !partiallyResolved && ownsAllBest && commonBest ? commonBest : undefined
  const releases = picked.flatMap(pick => pick.rows(pick.outcome === 'listed' ? sharedBatch : undefined))
  if (!sharedBatch && releases.some(release => release.episode_selection)) {
    const targets = releases.filter(release => release.target)
    if (targets.length) {
      bestGroup = [...new Set(targets.map(release => release.releaseGroup))].join(' + ')
      bestSize = targets.reduce((sum, release) => sum + release.size, 0)
    }
  }
  const status = partiallyResolved ? 'partial' : ownsAllBest ? 'best' : 'upgrade'
  return {
    ...common,
    key: `${source}:${alid}:${season}:${bestGroup}`,
    status,
    upgrade_available: partiallyResolved && !ownsAllBest,
    best_group: bestGroup,
    best_size: bestSize,
    releases,
  }
}

function batchKey(release: ReleaseCandidate): string | null {
  const hashes = release.info_hashes.flatMap(hash => normalizeInfoHash(hash) ?? []).sort()
  return hashes.length ? `${groupKey(release.releaseGroup)}\0${hashes.join('\0')}` : null
}

/** Each part lists the batch at the size of its own files, or at the size of the whole where it names none. */
function batchSize(parts: Pick<PickedPart, 'target' | 'alternatives'>[], batch: ReleaseCandidate): number {
  const key = batchKey(batch)
  const sizes = new Map<string, number>()
  for (const { target, alternatives } of parts) {
    const listed = [target, ...alternatives].find(release => batchKey(release) === key)
    if (!listed?.selected_files?.length) return batch.size
    sizes.set(JSON.stringify(listed.selected_files), listed.size)
  }
  return [...sizes.values()].reduce((sum, size) => sum + size, 0)
}

function commonBestRelease(
  parts: Pick<PickedPart, 'target' | 'alternatives' | 'blocked' | 'settled'>[],
  heldGroups: Set<string>,
  strict: boolean,
): ReleaseCandidate | null {
  if (parts.length < 2 || (strict && parts.some(part => !part.settled))) return null
  let common: Set<string> | null = null
  const releases = new Map<string, ReleaseCandidate>()
  for (const part of parts) {
    const keys = new Set<string>()
    const shareable = strict && !part.blocked ? [part.target] : [part.target, ...part.alternatives]
    for (const release of shareable) {
      if (!release.is_best || !isDownloadable(release) || !heldGroups.has(groupKey(release.releaseGroup))) continue
      const key = batchKey(release)
      if (!key) continue
      keys.add(key)
      if (!releases.has(key)) releases.set(key, release)
    }
    if (common === null) common = keys
    else {
      const intersection = new Set<string>()
      for (const key of common) if (keys.has(key)) intersection.add(key)
      common = intersection
    }
    if (!common.size) return null
  }
  const commonKeys = common as Set<string>
  return [...commonKeys]
    .map(key => releases.get(key)!)
    .reduce<ReleaseCandidate | null>((best, release) => (!best || release.size > best.size ? release : best), null)
}
