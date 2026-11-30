import { seasonTag } from '../shared/ids.js'
import type {
  ChainEntry,
  ChainPart,
  ResultItem,
  LocalItem,
  LocalSeason,
  ReleaseCandidate,
  SonarrEpisode,
  ReleasePreferences,
  SeaDexEntry,
  ResolvedPart,
} from './types.js'
import type { TrackerMode } from '../shared/contracts.js'
import {
  effectiveSeasonParts,
  entryParts,
  exclusionReason,
  isDownloadable,
  localPartOwnership,
  pickBest,
  commonBestRelease,
  orderedPartReleases,
  releaseDict,
} from './matching.js'
import { verifyPart, type PartVerification } from './verification.js'
import {
  episodeBytes,
  episodesNumberedAhead,
  mappedSeasonScopes,
  labelledSeason,
  movieOrSpecialsScope,
  sameSource,
  unscoped,
  type MappedPart,
} from './season-scope.js'
import { regularEpisodes, type EpisodeAnchor } from './episode-map.js'
import { seriesEpisodes } from './library.js'
import { sameRelease } from '../shared/releases.js'
import { releaseForbidden } from '../shared/download-plan.js'
import { episodeMisfitReason } from '../shared/episode-order.js'
import { sourceKeyOf } from '../shared/arr-instances.js'
import { trackerCoverage } from '../shared/send-routes.js'
import {
  DEFAULT_RELEASE_PREFERENCES,
  DEFAULT_TRACKER_MODE,
  PREFERENCE_BLOCKED_REASON,
  PRIVATE_ONLY_REASON,
  unreachableTrackerReason,
} from '../shared/settings.js'

export interface ResolvedSeasonChain {
  entry: ChainEntry | undefined
  multiSeasonSplit: boolean
  /** The title's split seasons, when `multiSeasonSplit` is set. */
  splitSeasons?: number[]
  /** For a multi-season split: the Sonarr episodes of every season the one AniList entry spans. */
  spanEpisodes?: number
}

function localSeasonEpisodeCount(local?: LocalSeason): number {
  if (!local) return 0
  const count = local.episode_count
  if (Number.isSafeInteger(count) && Number(count) > 0) return Number(count)
  return new Set((local.episode_numbers || []).filter(number => Number.isSafeInteger(number) && number > 0)).size
}

export function resolveSeasonChainEntry(item: LocalItem, season: number, chain: ChainEntry[]): ResolvedSeasonChain {
  if (season === 0) return { entry: chain[0], multiSeasonSplit: false }
  const seasonNumbers = Object.keys(item.seasons || {})
    .map(Number)
    .filter(n => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b)
  if (seasonNumbers[0] !== 1 || !seasonNumbers.includes(season)) {
    return { entry: chain.find(entry => entry.season === season), multiSeasonSplit: false }
  }
  let chainIndex = 0
  let seasonIndex = 0
  let aligned = false
  const unresolved = { entry: undefined, multiSeasonSplit: false }
  while (seasonIndex < seasonNumbers.length && chainIndex < chain.length) {
    const currentSeason = seasonNumbers[seasonIndex]
    const localCount = localSeasonEpisodeCount(item.seasons[currentSeason])
    const currentChain = chain[chainIndex]
    const chainCount = Number(currentChain?.episodeCount || 0)
    const nextSeason = seasonNumbers[seasonIndex + 1]
    const nextLocalCount = nextSeason !== undefined ? localSeasonEpisodeCount(item.seasons[nextSeason]) : 0
    if (currentSeason !== seasonIndex + 1 || (aligned && (!localCount || !chainCount))) return unresolved

    // Case 1: One continuous AniList entry split across multiple TVDB seasons (e.g. Bleach S01-S16 -> 269).
    if (
      currentChain.parts.length === 1 &&
      chainCount > 0 &&
      localCount > 0 &&
      nextLocalCount > 0 &&
      localCount + nextLocalCount <= chainCount
    ) {
      let offset = 0
      let splitIndex = seasonIndex
      const splits: { season: number; count: number }[] = []
      while (splitIndex < seasonNumbers.length) {
        const splitSeason = seasonNumbers[splitIndex]
        const splitCount = localSeasonEpisodeCount(item.seasons[splitSeason])
        if (splitSeason !== splitIndex + 1 || splitCount <= 0 || offset + splitCount > chainCount) break
        splits.push({ season: splitSeason, count: splitCount })
        offset += splitCount
        splitIndex += 1
        if (offset === chainCount) break
      }
      // A partial sum cannot establish that TVDB split a continuous entry.
      // The first season retains its title anchor; later seasons need review.
      if (offset !== chainCount)
        return currentSeason === season ? { entry: currentChain, multiSeasonSplit: false } : unresolved
      const split = splits.find(part => part.season === season)
      if (split)
        return {
          entry: {
            ...currentChain,
            season,
            episodeCount: split.count,
            parts: [{ ...currentChain.parts[0], episodeCount: split.count }],
          },
          multiSeasonSplit: true,
          splitSeasons: splits.map(part => part.season),
          spanEpisodes: chainCount,
        }
      seasonIndex = splitIndex
      aligned = true
      chainIndex += 1
      continue
    }

    // Case 2: Multiple AniList sequel entries grouped into a single TVDB season (e.g. Bleach S17 -> TYBW Cours 1-4).
    const nextChainCount = Number(chain[chainIndex + 1]?.episodeCount || 0)
    if (localCount > 0 && chainCount > 0 && nextChainCount > 0 && chainCount + nextChainCount <= localCount) {
      const mergedEntries: ChainEntry[] = []
      let mergedEpisodes = 0
      let mergeIndex = chainIndex
      while (mergeIndex < chain.length) {
        const candidate = chain[mergeIndex]
        const candidateCount = Number(candidate?.episodeCount || 0)
        if (candidateCount <= 0 || mergedEpisodes + candidateCount > localCount) break
        mergedEntries.push(candidate)
        mergedEpisodes += candidateCount
        mergeIndex += 1
      }
      if (mergedEpisodes === localCount && currentSeason === season) {
        const first = mergedEntries[0]
        const parts = mergedEntries.flatMap(entry => entryParts(entry))
        return {
          entry: {
            season,
            id: first.id,
            ids: mergedEntries.flatMap(entry => entry.ids),
            parts,
            cover: first.cover,
            banner: first.banner,
            episodeCount: mergedEpisodes,
          },
          multiSeasonSplit: false,
        }
      }
      if (mergedEpisodes === localCount) {
        chainIndex = mergeIndex
        seasonIndex += 1
        aligned = true
        continue
      }
    }

    if (currentSeason === season) {
      return { entry: currentChain, multiSeasonSplit: false }
    }
    if (nextSeason !== undefined && !nextLocalCount && chainCount > localCount) return unresolved
    seasonIndex += 1
    chainIndex += 1
  }
  return { entry: undefined, multiSeasonSplit: false }
}

/**
 * Every episode Sonarr lists for the series. An item read without its episode list has those of the regular seasons
 * it shows, read as Sonarr's episodes without absolute numbers are, so numbered absolutely in order.
 */
function sonarrEpisodes(item: LocalItem): SonarrEpisode[] {
  if (item.episodes) return item.episodes
  return seriesEpisodes(
    Object.entries(item.seasons || {}).flatMap(([season, local]) => {
      if (!(Number(season) > 0)) return []
      const numbers = local.episode_numbers?.length
        ? new Set(local.episode_numbers)
        : Array.from({ length: localSeasonEpisodeCount(local) }, (_, index) => index + 1)
      return [...numbers].map(episodeNumber => ({ seasonNumber: Number(season), episodeNumber }))
    }),
  )
}

/**
 * Where each of a season's parts stands in Sonarr, the episode map's anchor: the Sonarr episodes the parts share out
 * (`effectiveSeasonParts`), and for a share of a split season the place among the series' regular episodes where its
 * entry starts, the first episode of the first split season.
 */
function seasonAnchors(
  episodes: SonarrEpisode[],
  season: number,
  parts: ChainPart[],
  splitSeasons?: number[],
): EpisodeAnchor[] {
  const regular = regularEpisodes(episodes)
  const own = regular.filter(episode => episode.season === season).map(episode => episode.episode)
  const entryStart = splitSeasons?.length ? regular.findIndex(episode => episode.season === splitSeasons[0]) + 1 : 0
  return parts.map(part => ({
    season,
    episodes: part.episodeNumbers || (parts.length === 1 ? own : []),
    ...(entryStart > 0 ? { entryStart } : {}),
  }))
}

/**
 * The title's other Sonarr seasons whose SeaDex entries list the same source as a release of `season`, the evidence
 * that it is a multi-season batch: those whose chain entry AniList matches has a SeaDex entry listing it, and a split
 * season's other split seasons, as a split season's releases are its entry's.
 */
function seasonsAlsoListing(
  item: LocalItem,
  episodes: SonarrEpisode[],
  season: number,
  {
    chain,
    best,
    own,
    splitSeasons = [],
  }: { chain: ChainEntry[]; best: Map<number, SeaDexEntry>; own: ChainPart[]; splitSeasons?: number[] },
): (release: ReleaseCandidate) => number[] {
  const ownIds = new Set(own.map(part => part.id))
  const others = [...new Set(regularEpisodes(episodes).map(episode => episode.season))].flatMap(other => {
    if (other === season) return []
    const { entry } = resolveSeasonChainEntry(item, other, chain)
    return entry ? [{ season: other, entry }] : []
  })
  const split = splitSeasons.filter(other => other !== season)
  return release => [
    ...split,
    ...others.flatMap(other =>
      entryParts(other.entry).some(
        part => !ownIds.has(part.id) && (best.get(part.id)?.releases || []).some(listed => sameSource(listed, release)),
      )
        ? [other.season]
        : [],
    ),
  ]
}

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
   * fetched. The scan reads them once; `assessSeason` itself asks nobody.
   */
  coveredTrackers?: readonly string[]
}

export const DEFAULT_ASSESSMENT: AssessmentSettings = {
  preferences: DEFAULT_RELEASE_PREFERENCES,
  verify: true,
  trackers: DEFAULT_TRACKER_MODE,
}
export { PREFERENCE_BLOCKED_REASON, PRIVATE_ONLY_REASON }

const groupKey = (group: string) => group.trim().toLowerCase()

/** Everything one season's recommendation is computed from. */
export interface SeasonAssessment {
  item: LocalItem
  season: number
  local: LocalSeason
  /** The title's AniList entries in season order. */
  chain: ChainEntry[]
  /** SeaDex entries by AniList ID. */
  best: Map<number, SeaDexEntry>
  libraryKey: string
  /** The user's manual title match, when there is one. */
  mappingId?: number
  arrUrl: string | null
  /** The user's manual match for this season, which replaces the automatic chain entry. */
  override?: { entry: ChainEntry | null; groupId: number | null; ids: number[] }
  /** Release preferences and ownership verification; defaults apply when omitted. */
  settings?: AssessmentSettings
}

export function assessSeason({
  item,
  season,
  local,
  chain,
  best,
  libraryKey,
  mappingId,
  arrUrl,
  override,
  settings = DEFAULT_ASSESSMENT,
}: SeasonAssessment): ResultItem {
  const localGroups: string[] = local.groups
  const automatic = resolveSeasonChainEntry(item, season, chain)
  const sameContinuousEntry =
    override?.entry &&
    automatic.multiSeasonSplit &&
    override.entry.ids.length === 1 &&
    override.entry.id === automatic.entry?.id
  const { entry, multiSeasonSplit, splitSeasons, spanEpisodes } = override
    ? {
        entry: sameContinuousEntry ? automatic.entry : override.entry,
        multiSeasonSplit: Boolean(sameContinuousEntry),
        splitSeasons: sameContinuousEntry ? automatic.splitSeasons : undefined,
        spanEpisodes: sameContinuousEntry ? automatic.spanEpisodes : undefined,
      }
    : automatic
  const groupId = override ? override.groupId : (chain[0]?.id ?? null)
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
      season_mapping_override: Boolean(override),
      ...(override ? { anilist_ids: override.ids } : {}),
      status: 'missing',
      match_status: 'unmatched',
      have: [...localGroups].sort(),
      local_size: local.size || 0,
      missing_episode_count: local.missing_episode_count,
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
  // A movie is a single file, so a per-episode size limit says nothing about it.
  const preferences = season === 0 ? { ...settings.preferences, max_episode_gb: 0 } : settings.preferences
  const anilistParts = entryParts(entry)
  // The files of a multi-series release are matched against the part's AniList title and Sonarr's titles for this
  // season alone, as a title for every season names the whole series.
  const partTitles = (part: ChainPart) => [
    ...(part.title ? [part.title] : []),
    ...(item.alternate_titles || []).filter(alternate => alternate.season === season).map(alternate => alternate.title),
  ]
  // A Sonarr season's files are looked up among Sonarr's episodes. A movie or the specials of season 0 have no
  // regular episodes to look them up in, and take theirs by count (`movieOrSpecialsScope`).
  const mapsEpisodes = item.arr === 'Sonarr' && season > 0
  // A part's candidates are every release of its SeaDex entry. The episode map says which of them a Sonarr season's
  // part lists; a movie or season 0 lists them all. Null where the entry lists none.
  const partCandidates = (part: ChainPart): ReleaseCandidate[] | null => {
    const releases = best.get(part.id)?.releases
    return releases?.length ? releases : null
  }
  // A release listed on the first part that numbers an episode 0 shows the season to have a leading episode.
  const numberedAhead = Math.max(
    0,
    ...((anilistParts[0] && partCandidates(anilistParts[0])) || []).map(candidate =>
      episodesNumberedAhead(candidate, season, partTitles(anilistParts[0])),
    ),
  )
  const parts = effectiveSeasonParts(local, anilistParts, numberedAhead)
  const partOwnership = localPartOwnership(local, parts)
  const common: Omit<ResultItem, 'key' | 'status' | 'best_group' | 'best_size' | 'releases'> = {
    group_id: groupId,
    arr: item.arr,
    ...instance,
    title: item.title,
    ...searchTitles,
    season,
    ...(multiSeasonSplit && splitSeasons?.length ? { split_seasons: splitSeasons } : {}),
    have: [...localGroups].sort(),
    match_status: 'matched',
    missing_episode_count: local.missing_episode_count,
    library_key: libraryKey,
    mapping_override: Boolean(mappingId),
    season_mapping_override: Boolean(override),
    have_by_part: partOwnership.have,
    owned_by_part: partOwnership.owned,
    precise_part_ownership: partOwnership.precise,
    local_size_by_part: partOwnership.sizes,
    local_size: local.size || 0,
    url: null,
    notes: null,
    image: entry.cover || null,
    banner: entry.banner || null,
    anilist_id: alid,
    arr_url: arrUrl,
  }
  const resolved: ResolvedPart[] = []
  const resolvedOutcome: number[] = []
  const sources: { label: string; url: string }[] = []
  const unavailableParts: { label: string; reason: string }[] = []
  const outcomes: ('missing' | 'uncovered' | 'resolved')[] = []
  const partName = (label: string | null) => label || (season ? seasonTag(season) : 'Movie')
  // Reachable mode: a private-tracker release can only be fetched where Prowlarr has an indexer for its tracker.
  const covered = trackerCoverage(settings.coveredTrackers || [])
  const unreachable = (release: ReleaseCandidate) =>
    settings.trackers === 'reachable' && !isDownloadable(release) && !covered(release.tracker)
  /** The private-tracker release each part's target replaced because Prowlarr cannot reach its tracker. */
  const displaced = new Map<ResolvedPart, ReleaseCandidate>()
  const anilistEpisodes = (index: number) =>
    multiSeasonSplit ? Number(spanEpisodes || 0) : Number(anilistParts[index]?.episodeCount || 0)
  // A Sonarr season's scope is decided through the episode map. AniList says which SeaDex entry is which Sonarr season
  // and where its parts start; the anchors are Sonarr's episodes.
  const episodes = mapsEpisodes ? sonarrEpisodes(item) : []
  const anchors = seasonAnchors(episodes, season, parts, multiSeasonSplit ? splitSeasons : undefined)
  const mappedScopes = mapsEpisodes
    ? mappedSeasonScopes({
        episodes,
        parts: parts.map((part, index): MappedPart => ({
          anchor: anchors[index],
          titles: partTitles(part),
          anilistEpisodes: anilistEpisodes(index),
          candidates: partCandidates(part) || [],
        })),
        alsoListedFor: seasonsAlsoListing(item, episodes, season, {
          chain,
          best,
          own: anilistParts,
          ...(multiSeasonSplit ? { splitSeasons } : {}),
        }),
        ...(item.episode_order ? { episodeOrder: item.episode_order } : {}),
      })
    : undefined
  // The episodes a release is measured against where its own are not looked up: a Sonarr season's part's own, which
  // its season scope compares a release taken whole with. A movie or a specials season counts them as a release that
  // numbers the leading episodes does: those Sonarr has, and the leading episodes with the first part.
  const releaseEpisodes = (part: ChainPart) =>
    part.episodeCount === null || mapsEpisodes
      ? part.episodeCount
      : part.episodeCount + Number(part.leadingEpisodes || 0)
  // The episodes the parts before each part take, where a movie or a specials season takes its share of a release.
  let partStart = 0
  for (const [partIndex, part] of parts.entries()) {
    const start = partStart
    partStart += Number(releaseEpisodes(part) || 0)
    const label = parts.length > 1 ? `Cour ${partIndex + 1}` : null
    const source = best.get(part.id)
    if (!source) {
      outcomes.push('missing')
      unavailableParts.push({ label: partName(label), reason: 'Not listed on SeaDex' })
      continue
    }
    sources.push({ label: label || 'seadex.moe', url: source.url })
    // The same array the episode map was handed, as its scopes are read by position.
    const candidates = partCandidates(part)
    if (!candidates) {
      outcomes.push('uncovered')
      unavailableParts.push({ label: partName(label), reason: 'No releases available on SeaDex' })
      continue
    }
    // The catalog is shared between library titles, so each release is listed for the season as a copy, with the
    // episode order it does not fit judged on the season the release is read in. A Sonarr season's part lists only the
    // releases of its entry whose files the episode map places on its own episodes, or that it takes whole, and a split
    // season only those holding all its own episodes; a split season's release is listed as its own episodes, any
    // other as the whole release. Each carries its season scope, which the pick compares, and the size of one episode
    // of it the per-episode limit reads: of the part's files, over the episodes they are placed on.
    const mapped = mappedScopes?.[partIndex]
    const listedCandidates = candidates.map((candidate, index) => {
      const countedBytes = () =>
        episodeBytes(
          candidate,
          multiSeasonSplit ? part.episodeNumbers?.length || part.episodeCount : releaseEpisodes(part),
          season,
          partTitles(part),
        )
      // A movie or a specials season lists every release of its entry whole, and takes its files once it is picked.
      // The pick compares it on its files labelled with the season it is read in.
      if (!mapped)
        return { ...candidate, episode_bytes: countedBytes(), labelled_season: labelledSeason(candidate, season) }
      const scoped = mapped[index]
      if (!scoped) return null
      const { season_scope } = scoped
      return {
        ...(multiSeasonSplit ? scoped : unscoped(candidate)),
        ...(scoped.episode_misfit ? { episode_misfit: scoped.episode_misfit } : {}),
        episode_bytes: season_scope.missing_episodes
          ? season_scope.size / Math.max(1, season_scope.file_count)
          : countedBytes(),
        season_scope,
      }
    })
    // The releases of the entry's release list that the part lists.
    const listedReleases = listedCandidates.flatMap(listed => (listed ? [listed] : []))
    // Public-tracker mode treats a release nobody can fetch without a private-tracker account as unlisted,
    // unless the library already holds it: then it stays listed, so your own release is recognized, but never targeted.
    const publicOnly = settings.trackers === 'public'
    const ownedGroups = new Set((partOwnership.owned[label || ''] || []).map(groupKey))
    const publicCandidates = publicOnly ? listedReleases.filter(isDownloadable) : listedReleases
    const ownedPrivate = publicOnly
      ? listedReleases.filter(
          candidate => !isDownloadable(candidate) && ownedGroups.has(groupKey(candidate.releaseGroup)),
        )
      : []
    if (listedReleases.length && !publicCandidates.length && !ownedPrivate.length) {
      outcomes.push('uncovered')
      unavailableParts.push({ label: partName(label), reason: PRIVATE_ONLY_REASON })
      continue
    }
    const withExclusion = (candidate: ReleaseCandidate): ReleaseCandidate => {
      const misfit = candidate.episode_misfit
      if (misfit)
        return {
          ...candidate,
          excluded_by: episodeMisfitReason(candidate.releaseGroup, season, misfit),
          excluded_kind: 'episode_order',
        }
      const reason = exclusionReason(candidate, releaseEpisodes(part), preferences)
      return reason ? { ...candidate, excluded_by: reason, excluded_kind: 'preferences' } : candidate
    }
    const eligibleCandidates = (publicCandidates.length ? publicCandidates : ownedPrivate).map(withExclusion)
    // A release whose numbering does not fit is never the target, like any excluded release; another can be.
    let [selected, alternatives] = pickBest(eligibleCandidates, releaseEpisodes(part), preferences)
    // When the preferences or the episode order exclude every release, SeaDex's own pick still shows what the
    // library holds.
    const blocked = !selected && eligibleCandidates.length > 0
    if (blocked)
      [selected, alternatives] = pickBest(eligibleCandidates, releaseEpisodes(part), DEFAULT_RELEASE_PREFERENCES, {
        seadexPick: true,
      })
    if (publicCandidates.length) alternatives = [...alternatives, ...ownedPrivate.map(withExclusion)]
    // Reachable mode: a target Prowlarr cannot fetch gives way to the pick among the releases that can be fetched,
    // public ones and those on a covered tracker: a best-flagged one, or an alternative when none is flagged.
    // Where SeaDex lists nothing else that can be fetched, the target stays.
    let replaced: ReleaseCandidate | undefined
    if (selected && !blocked && unreachable(selected)) {
      const chosen = selected
      const [replacement] = pickBest(
        eligibleCandidates.filter(candidate => !unreachable(candidate)),
        releaseEpisodes(part),
        preferences,
      )
      if (replacement) {
        // The same release on a covered tracker is listed as one release with the chosen one. Any other pick
        // leaves the chosen release listed, where it says why it is not the target.
        if (!sameRelease(replacement, chosen, true)) {
          replaced = {
            ...chosen,
            excluded_by: unreachableTrackerReason(chosen.tracker),
            excluded_kind: 'unreachable_tracker',
          }
        }
        selected = replacement
        alternatives = eligibleCandidates
          .filter(candidate => candidate !== replacement)
          .map(candidate => (candidate === chosen ? replaced || chosen : candidate))
      }
    }
    if (!selected) {
      outcomes.push('uncovered')
      unavailableParts.push({
        label: partName(label),
        reason: multiSeasonSplit ? 'No releases available on SeaDex' : 'No release candidates available',
      })
      continue
    }
    resolvedOutcome.push(outcomes.length)
    outcomes.push('resolved')
    // Each listed release takes the files its season scope selects; one that does not fit the episode order is never
    // downloaded and selects none.
    const scope = (release: ReleaseCandidate): ReleaseCandidate => {
      if (!mapped) {
        const { labelled_season: _labelled, ...listed } = release
        return movieOrSpecialsScope(listed, {
          season,
          titles: partTitles(part),
          episodes: releaseEpisodes(part),
          start,
        })
      }
      const { season_scope: scoped, ...listed } = release
      if (!scoped) return release
      const { missing_episodes: _missing, ...files } = scoped
      return { ...unscoped(listed), ...files }
    }
    resolved.push({
      label,
      source,
      best: scope(selected),
      alts: alternatives.map(scope),
      ...(blocked ? { blocked } : {}),
      ...(part.episodeNumbers ? { episodeNumbers: part.episodeNumbers } : {}),
    })
    const resolvedPart = resolved[resolved.length - 1]
    if (replaced) displaced.set(resolvedPart, resolvedPart.alts[alternatives.indexOf(replaced)])
  }
  common.urls = sources
  common.anilist_ids = parts.map(part => part.id)
  common.unavailable_parts = unavailableParts
  // Flagged only while private trackers are the sole reason a part is unavailable.
  const notePrivateOnly = () => {
    if (unavailableParts.length && unavailableParts.every(part => part.reason === PRIVATE_ONLY_REASON))
      common.private_only = true
    else delete common.private_only
  }
  notePrivateOnly()
  common.notes_by_part = Object.fromEntries(resolved.map(part => [part.label || '', part.source.notes || '-']))
  if (sources.length) {
    common.url = sources[0].url
    const notes = [...new Set(resolved.map(part => part.source.notes || '-').filter(note => note !== '-'))]
    common.notes = notes.length ? notes.join('\n') : '-'
  }
  if (!resolved.length) {
    const status = outcomes.includes('missing') ? 'missing' : 'uncovered'
    return {
      ...common,
      key: `${source}:${alid}:${season}:${status}`,
      status,
      best_group: null,
      best_size: 0,
      releases: [],
    }
  }

  // Ownership: release group names, corrected by the file-size fingerprint of each listed release.
  const candidatesOf = (part: ResolvedPart) => [part.best, ...part.alts]
  const verification = resolved.map((part): PartVerification =>
    settings.verify && (parts.length === 1 || part.episodeNumbers)
      ? verifyPart(local, part.episodeNumbers, partOwnership.owned[part.label || ''] || [], candidatesOf(part))
      : { verified: [], mismatched: [], other: [], matches: [] },
  )
  const ownedByPart = resolved.map((part, index) => {
    const owned = new Set<string>((partOwnership.owned[part.label || ''] || []).map(groupKey))
    // Holding another of a group's releases is not holding the group's best release.
    for (const group of [...verification[index].mismatched, ...verification[index].other]) owned.delete(groupKey(group))
    for (const group of verification[index].verified) owned.add(groupKey(group))
    return owned
  })
  const byPart = (pick: (index: number) => string[]) =>
    Object.fromEntries(
      resolved.flatMap((part, index) => (pick(index).length ? [[part.label || '', [...pick(index)].sort()]] : [])),
    )
  const verifiedByPart = byPart(index => verification[index].verified)
  const mismatchedByPart = byPart(index => verification[index].mismatched)
  if (Object.keys(verifiedByPart).length) common.verified_by_part = verifiedByPart
  if (Object.keys(mismatchedByPart).length) common.mismatched_by_part = mismatchedByPart

  // SeaDex marks its picks as best; an unmarked listing treats the chosen release as its best.
  // A release that gave way in reachable mode was that choice, so it keeps the kind it has in private mode.
  const isBestKind = (part: ResolvedPart, release: ReleaseCandidate) =>
    release.is_best ||
    (!candidatesOf(part).some(candidate => candidate.is_best) &&
      [part.best, displaced.get(part)].some(
        chosen => chosen && groupKey(release.releaseGroup) === groupKey(chosen.releaseGroup),
      ))
  // The pick that replaced an unreachable release is what the part is judged against, whatever its kind.
  const replacesUnreachable = (part: ResolvedPart, release: ReleaseCandidate) =>
    displaced.has(part) && sameRelease(release, part.best, true)
  const settlingGroups = (part: ResolvedPart): Set<string> =>
    preferences.strict && !part.blocked
      ? new Set([groupKey(part.best.releaseGroup)])
      : new Set(
          candidatesOf(part)
            .filter(
              release =>
                isBestKind(part, release) || preferences.accept_alternatives || replacesUnreachable(part, release),
            )
            .map(release => groupKey(release.releaseGroup)),
        )
  // A group can list several releases, so a release settles its part by itself, not by its group name.
  const releaseSettles = (part: ResolvedPart, release: ReleaseCandidate) =>
    preferences.strict && !part.blocked
      ? sameRelease(release, part.best, true)
      : preferences.accept_alternatives ||
        replacesUnreachable(part, release) ||
        candidatesOf(part).some(listing => isBestKind(part, listing) && sameRelease(listing, release, true))
  const settled = resolved.map(
    (part, index) =>
      [...settlingGroups(part)].some(group => ownedByPart[index].has(group)) ||
      verification[index].matches.some(release => releaseSettles(part, release)),
  )
  // A part whose releases the preferences all exclude has nothing to offer unless the library already settles it.
  // When SeaDex's own pick is excluded for its episode numbering, the better release still exists: the part keeps
  // its upgrade, and having no release to offer keeps it from being wanted.
  const dormant = resolved.map(
    (part, index) => Boolean(part.blocked) && !settled[index] && !releaseForbidden(part.best),
  )
  resolved.forEach((part, index) => {
    if (!dormant[index]) return
    outcomes[resolvedOutcome[index]] = 'uncovered'
    unavailableParts.push({ label: partName(part.label), reason: PREFERENCE_BLOCKED_REASON })
  })
  notePrivateOnly()
  // A part listed with an owned batch first still lists its target, and as its copy with a torrent.
  const listReleases = (part: ResolvedPart, primary: ReleaseCandidate) => {
    const matches = verification[resolved.indexOf(part)].matches
    const others = primary === part.best ? part.alts : [part.best, ...part.alts]
    return orderedPartReleases(primary, others).map(([, release]) => {
      const kind = isBestKind(part, release) ? 'best' : 'alt'
      const satisfies = releaseSettles(part, release)
      return releaseDict(kind, release, part.label, part.source.url, {
        // A private-tracker release is never a public-tracker mode target, even when it is all the library holds.
        // Nor is the release Prowlarr cannot reach, whose place another release took.
        target:
          !part.blocked &&
          release !== displaced.get(part) &&
          sameRelease(release, part.best, true) &&
          (settings.trackers !== 'public' || isDownloadable(release)),
        // Stored only where it departs from the kind, which is what older results imply.
        ...(satisfies !== (kind === 'best') ? { satisfies } : {}),
        ...(matches.some(match => sameRelease(match, release)) ? { files_match: true } : {}),
      })
    })
  }
  const active = resolved.filter((_, index) => !dormant[index])
  if (!active.length) {
    const status = outcomes.includes('missing') ? 'missing' : 'uncovered'
    return {
      ...common,
      key: `${source}:${alid}:${season}:${status}`,
      status,
      best_group: null,
      best_size: 0,
      preference_blocked: true,
      releases: resolved.flatMap(part => listReleases(part, part.best)),
    }
  }
  const partiallyResolved = outcomes.some(outcome => outcome !== 'resolved')
  const bestGroups = [...new Set(active.map(part => part.best.releaseGroup))]
  let bestGroup = bestGroups.join(' + ')
  let bestSize = active.reduce((sum, part) => sum + (part.best.size || 0), 0)
  let ownsAllBest = resolved.every((_, index) => dormant[index] || settled[index])
  const activeOwned = resolved.flatMap((_, index) => (dormant[index] ? [] : [ownedByPart[index]]))
  const commonOwnedGroups = [...activeOwned[0]].filter(group => activeOwned.every(groups => groups.has(group)))
  let commonBest = commonBestRelease(active, new Set(commonOwnedGroups))
  // In strict mode only the targeted release settles a part, so a shared batch must be that target.
  if (
    commonBest &&
    preferences.strict &&
    !active.every(part => part.blocked || groupKey(part.best.releaseGroup) === groupKey(commonBest!.releaseGroup))
  )
    commonBest = null
  if (commonBest) {
    bestGroup = commonBest.releaseGroup
    bestSize = commonBest.size || 0
    ownsAllBest = true
  }
  // The shared batch is listed in each part as that part's copy, scoped to the part's own files.
  const partCopy = (part: ResolvedPart, release: ReleaseCandidate) =>
    candidatesOf(part).find(candidate => sameRelease(candidate, release)) || release
  const releases = resolved.flatMap((part, index) =>
    listReleases(
      part,
      !dormant[index] && !partiallyResolved && ownsAllBest && commonBest ? partCopy(part, commonBest) : part.best,
    ),
  )
  const status = partiallyResolved ? 'partial' : ownsAllBest ? 'best' : 'upgrade'
  return {
    ...common,
    key: `${source}:${alid}:${season}:${bestGroup}`,
    status,
    ...(partiallyResolved ? { upgrade_available: !ownsAllBest } : {}),
    ...(dormant.some(Boolean) ? { preference_blocked: true } : {}),
    best_group: bestGroup,
    best_size: bestSize,
    releases,
  }
}
