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
import { seasonHoldings } from './part-ownership.js'
import { pickPart, type PickedPart, type SeasonPick } from './part-pick.js'
import { scopeTitle } from './season-scope.js'
import { layoutSeasons, type SeasonLayout, type SeasonMatch } from './season-layout.js'
import { isDownloadable } from '../shared/download-plan.js'
import { normalizeInfoHash } from '../shared/ids.js'
import { sourceKeyOf } from '../shared/arr-instances.js'
import { DEFAULT_RELEASE_PREFERENCES, DEFAULT_TRACKER_MODE } from '../shared/settings.js'

/** Settings that change how a season is judged; a change makes earlier results incomparable. */
export interface AssessmentSettings {
  preferences: ReleasePreferences
  /** Compare library file sizes with the listed release before counting it as owned. */
  verify: boolean
  /** In public mode, releases without a public torrent are treated as unlisted. */
  trackers: TrackerMode
  /**
   * Reachable mode only: the private trackers Prowlarr has a torrent indexer for, as SeaDex names them.
   * A target on any other private tracker gives way to the best release of its season or cour that can be
   * fetched. The scan reads them once; the assessment itself asks nobody.
   */
  coveredTrackers?: readonly string[]
}

export const DEFAULT_ASSESSMENT: AssessmentSettings = {
  preferences: DEFAULT_RELEASE_PREFERENCES,
  verify: true,
  trackers: DEFAULT_TRACKER_MODE,
}

/** Everything a title's recommendations are computed from. */
export interface TitleAssessment {
  item: LocalItem
  /** The title's AniList entries in season order; empty when every season is matched manually. */
  chain: ChainEntry[]
  /** The user's manual season matches, by Sonarr season, each resolved to its AniList entry. */
  matches?: ReadonlyMap<number, SeasonMatch>
  /** SeaDex entries by AniList ID. */
  catalog: Map<number, SeaDexEntry>
  /** Release preferences and ownership verification; defaults apply when omitted. */
  settings?: AssessmentSettings
  libraryKey: string
  /** The user's manual title match, when there is one. */
  mappingId?: number
  arrUrl: string | null
  /** The title's group ID, which the scan works out from its look-ups; the chain's first entry when omitted. */
  groupId?: number | null
}

/** What every season of a title is assessed with, besides its layout. */
interface TitleContext extends Omit<TitleAssessment, 'matches' | 'settings' | 'groupId'> {
  settings: AssessmentSettings
  groupId: number | null
}

/**
 * Every season's recommendation for a title, in season order: the seasons the library shows are laid out once
 * (`layoutSeasons`), the season scope of every release their parts list is worked out once across them
 * (`scopeTitle`), and each season is assessed against its layout. A season with no AniList entry is unmatched.
 */
export function assessTitle({
  matches,
  settings = DEFAULT_ASSESSMENT,
  groupId,
  ...title
}: TitleAssessment): ResultItem[] {
  const { episodes, seasons } = layoutSeasons({ item: title.item, chain: title.chain, matches })
  const context: TitleContext = {
    ...title,
    settings,
    groupId: groupId === undefined ? (title.chain[0]?.id ?? null) : groupId,
  }
  const scopes = scopeTitle({ item: title.item, catalog: title.catalog, episodes, seasons })
  return seasons.map(laid => assessSeason(laid, context, scopes.get(laid) || []))
}

/**
 * One season's recommendation against its layout. `scopes` are its parts' releases as `scopeTitle` gives them, each
 * part's in the order of its SeaDex entry.
 */
function assessSeason(
  laid: SeasonLayout,
  { item, chain, catalog, libraryKey, mappingId, arrUrl, groupId, settings }: TitleContext,
  scopes: (ScopedCandidate | null)[][],
): ResultItem {
  const { season, entry, match, split } = laid
  const local = item.seasons[season]
  const localGroups: string[] = local.groups
  // Results of an additional instance carry its key prefix, so the same anime in two libraries stays two results.
  const source = sourceKeyOf(item)
  const instance = item.instance
    ? { instance: item.instance, ...(item.instance_name ? { instance_name: item.instance_name } : {}) }
    : {}
  // Sonarr's own search terms for this season: titles for every season, and those of this season.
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
    have: [...localGroups].sort(),
    match_status: 'matched',
    upgrade_available: false,
    ...missingEpisodes,
    library_key: libraryKey,
    mapping_override: Boolean(mappingId),
    season_mapping_override: Boolean(match),
    precise_part_ownership: precise,
    local_size: local.size || 0,
    url: null,
    notes: null,
    image: entry.cover || null,
    banner: entry.banner || null,
    anilist_id: alid,
    arr_url: arrUrl,
  }
  // Each part's releases are those of its SeaDex entry that the part lists, as the season scope gives them.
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
  // Each part's record, in layout order.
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
      local_size: held.size,
      ...(notes ? { notes } : {}),
      ignored: false,
    }
  })
  const seadexUrl = picks.map(pick => pick.url).find(Boolean)
  if (seadexUrl) {
    common.url = seadexUrl
    const notes = [...new Set(picked.map(pick => pick.notes).filter(Boolean))]
    // The season's own notes say `-` when SeaDex gives none, as results always have.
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
  // The parts with a release to offer; a part outside preferences lists its releases, but offers none.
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
  // A part SeaDex offers nothing, or whose releases cover only some of its episodes, leaves the season partly listed.
  const partiallyResolved = picks.some(pick => pick.outcome !== 'listed' || pick.uncoveredEpisodes.length > 0)
  const bestGroups = [...new Set(active.map(pick => pick.target.releaseGroup))]
  let bestGroup = bestGroups.join(' + ')
  let bestSize = active.reduce((sum, pick) => sum + (pick.target.size || 0), 0)
  let ownsAllBest = picked.every(pick => pick.outcome === 'outside_preferences' || pick.settled)
  const activeOwned = active.map(pick => pick.heldGroups)
  const commonOwnedGroups = [...activeOwned[0]].filter(group => activeOwned.every(groups => groups.has(group)))
  let commonBest = commonBestRelease(active, new Set(commonOwnedGroups))
  // In strict mode only the targeted release settles a part, so a shared batch must be that target.
  if (
    commonBest &&
    settings.preferences.strict &&
    !active.every(pick => pick.blocked || groupKey(pick.target.releaseGroup) === groupKey(commonBest!.releaseGroup))
  )
    commonBest = null
  if (commonBest) {
    bestGroup = commonBest.releaseGroup
    bestSize = commonBest.size || 0
    ownsAllBest = true
  }
  // The shared batch is listed in each part as that part's copy, scoped to the part's own files.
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

/**
 * The batch the library holds that SeaDex lists as best for every one of a season's parts, the largest when several
 * are: a torrent of one of `heldGroups` that each part lists among its releases.
 */
function commonBestRelease(
  parts: Pick<PickedPart, 'target' | 'alternatives'>[],
  heldGroups: Set<string>,
): ReleaseCandidate | null {
  if (parts.length < 2) return null
  let common: Set<string> | null = null
  const releases = new Map<string, ReleaseCandidate>()
  for (const part of parts) {
    const keys = new Set<string>()
    for (const release of [part.target, ...part.alternatives]) {
      if (!release.is_best || !isDownloadable(release) || !heldGroups.has(groupKey(release.releaseGroup))) continue
      const hashes = release.info_hashes.flatMap(hash => normalizeInfoHash(hash) ?? []).sort()
      if (!hashes.length) continue
      const key = `${groupKey(release.releaseGroup)}\0${hashes.join('\0')}`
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
