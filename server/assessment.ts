import { seasonTag } from '../shared/ids.js'
import type {
  ChainEntry,
  ResultItem,
  LocalItem,
  ReleaseCandidate,
  SonarrEpisode,
  ReleasePreferences,
  SeaDexEntry,
  ResolvedPart,
} from './types.js'
import type { TrackerMode } from '../shared/contracts.js'
import {
  exclusionReason,
  isDownloadable,
  pickBest,
  commonBestRelease,
  orderedPartReleases,
  releaseDict,
} from './matching.js'
import { verifyPart, type PartVerification } from './verification.js'
import {
  episodeBytes,
  mappedSeasonScopes,
  labelledSeason,
  movieOrSpecialsScope,
  sameSource,
  unscoped,
  withBundledSpecials,
  type ListingSeason,
  type MappedPart,
} from './season-scope.js'
import {
  layoutSeasons,
  type LayoutPart,
  type OtherSeason,
  type SeasonLayout,
  type SeasonMatch,
} from './season-layout.js'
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

/**
 * The title's other Sonarr seasons whose SeaDex entries list the same source as a release of the season laid out, the
 * evidence that it is a multi-season batch: a split season's other split seasons, as a split season's releases are
 * its entry's, and the other seasons with a part whose SeaDex entry lists it. Each comes with the stretches of
 * Sonarr's absolute numbering its parts listing the release hold, which say whether it takes a bundled special.
 */
function seasonsAlsoListing(
  laid: SeasonLayout,
  catalog: Map<number, SeaDexEntry>,
): (release: ReleaseCandidate) => ListingSeason[] {
  const split = new Set((laid.split?.seasons || []).filter(other => other !== laid.season))
  const stretches = (parts: OtherSeason['parts']) =>
    parts.flatMap(part => (part.absoluteStretch ? [part.absoluteStretch] : []))
  return release => {
    const listing = new Map<number, ListingSeason>()
    for (const season of split) {
      const other = laid.otherSeasons.find(found => found.season === season)
      listing.set(season, { season, stretches: stretches(other?.parts || []) })
    }
    for (const other of laid.otherSeasons) {
      const listed = other.parts.filter(
        part =>
          other.ids.includes(part.id) &&
          (catalog.get(part.id)?.releases || []).some(candidate => sameSource(candidate, release)),
      )
      if (listed.length && !listing.has(other.season))
        listing.set(other.season, { season: other.season, stretches: stretches(listed) })
    }
    return [...listing.values()]
  }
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
   * fetched. The scan reads them once; the assessment itself asks nobody.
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
  /** Every episode Sonarr lists for the series, specials included. */
  episodes: SonarrEpisode[]
  settings: AssessmentSettings
  groupId: number | null
}

/**
 * Every season's recommendation for a title, in season order: the seasons the library shows are laid out once
 * (`layoutSeasons`), and each is assessed against its layout. A season with no AniList entry is unmatched.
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
    episodes,
    settings,
    groupId: groupId === undefined ? (title.chain[0]?.id ?? null) : groupId,
  }
  return seasons.map(laid => assessSeason(laid, context))
}

/** A label keyed record of one value per part, as results save per-part fields. */
const byLabel = <Value>(parts: LayoutPart[], value: (part: LayoutPart) => Value): Record<string, Value> =>
  Object.fromEntries(parts.map(part => [part.label || '', value(part)]))

function assessSeason(
  laid: SeasonLayout,
  { item, episodes, chain, catalog, libraryKey, mappingId, arrUrl, groupId, settings }: TitleContext,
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
      ...(match ? { anilist_ids: match.ids } : {}),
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
  const { parts } = laid
  // A Sonarr season's files are looked up among Sonarr's episodes. A movie or the specials of season 0 have no
  // regular episodes to look them up in, and take theirs by count (`movieOrSpecialsScope`).
  const mapsEpisodes = item.arr === 'Sonarr' && season > 0
  // A part's candidates are every release of its SeaDex entry. The episode map says which of them a Sonarr season's
  // part lists; a movie or season 0 lists them all. Null where the entry lists none.
  const partCandidates = (part: LayoutPart): ReleaseCandidate[] | null => {
    const releases = catalog.get(part.id)?.releases
    return releases?.length ? releases : null
  }
  // The release groups holding every episode of each part, by its label.
  const ownedByLabel = byLabel(parts, part => part.ownership.owned)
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
    missing_episode_count: local.missing_episode_count,
    library_key: libraryKey,
    mapping_override: Boolean(mappingId),
    season_mapping_override: Boolean(match),
    have_by_part: byLabel(parts, part => part.ownership.have),
    owned_by_part: ownedByLabel,
    precise_part_ownership: laid.preciseOwnership,
    local_size_by_part: byLabel(parts, part => part.ownership.size),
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
  // A Sonarr season's scope is decided through the episode map, against the parts' anchors in Sonarr's episodes.
  const mappedScopes = mapsEpisodes
    ? mappedSeasonScopes({
        episodes,
        parts: parts.map((part): MappedPart => ({
          anchor: part.anchor,
          titles: part.titles,
          anilistEpisodes: part.anilistEpisodes,
          ...(part.absoluteStretch ? { absoluteStretch: part.absoluteStretch } : {}),
          candidates: partCandidates(part) || [],
        })),
        alsoListedFor: seasonsAlsoListing(laid, catalog),
        ...(item.episode_order ? { episodeOrder: item.episode_order } : {}),
      })
    : undefined
  // The episodes the parts before each part take, where a movie or a specials season takes its share of a release.
  let partStart = 0
  for (const [partIndex, part] of parts.entries()) {
    const start = partStart
    partStart += part.episodeCount
    const { label } = part
    const source = catalog.get(part.id)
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
          split ? part.episodeNumbers?.length || part.episodeCount : part.episodeCount,
          season,
          part.titles,
        )
      // A movie or a specials season lists every release of its entry whole, and takes its files once it is picked.
      // The pick compares it on its files labelled with the season it is read in.
      if (!mapped)
        return { ...candidate, episode_bytes: countedBytes(), labelled_season: labelledSeason(candidate, season) }
      const scoped = mapped[index]
      if (!scoped) return null
      const { season_scope } = scoped
      return {
        ...(split ? scoped : unscoped(candidate)),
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
    const ownedGroups = new Set(part.ownership.owned.map(groupKey))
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
      const reason = exclusionReason(candidate, part.episodeCount, preferences)
      return reason ? { ...candidate, excluded_by: reason, excluded_kind: 'preferences' } : candidate
    }
    const eligibleCandidates = (publicCandidates.length ? publicCandidates : ownedPrivate).map(withExclusion)
    // A release whose numbering does not fit is never the target, like any excluded release; another can be.
    let [selected, alternatives] = pickBest(eligibleCandidates, part.episodeCount, preferences)
    // When the preferences or the episode order exclude every release, SeaDex's own pick still shows what the
    // library holds.
    const blocked = !selected && eligibleCandidates.length > 0
    if (blocked)
      [selected, alternatives] = pickBest(eligibleCandidates, part.episodeCount, DEFAULT_RELEASE_PREFERENCES, {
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
        part.episodeCount,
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
        reason: split ? 'No releases available on SeaDex' : 'No release candidates available',
      })
      continue
    }
    resolvedOutcome.push(outcomes.length)
    outcomes.push('resolved')
    // Each listed release takes the files its season scope selects, and its bundled specials, which the pick ignored;
    // one that does not fit the episode order is never downloaded and selects none.
    const scope = (release: ReleaseCandidate): ReleaseCandidate => {
      if (!mapped) {
        const { labelled_season: _labelled, ...listed } = release
        return movieOrSpecialsScope(listed, {
          season,
          titles: part.titles,
          episodes: part.episodeCount,
          start,
        })
      }
      const { season_scope: scoped, ...listed } = release
      if (!scoped) return release
      const { missing_episodes: _missing, bundled_specials: bundled, ...files } = scoped
      return withBundledSpecials({ ...unscoped(listed), ...files }, bundled)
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
      ? verifyPart(local, part.episodeNumbers, ownedByLabel[part.label || ''] || [], candidatesOf(part))
      : { verified: [], mismatched: [], other: [], matches: [] },
  )
  const ownedByPart = resolved.map((part, index) => {
    const owned = new Set<string>((ownedByLabel[part.label || ''] || []).map(groupKey))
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
        ...(matches.some(matched => sameRelease(matched, release)) ? { files_match: true } : {}),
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
