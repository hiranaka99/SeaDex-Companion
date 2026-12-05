import { seasonTag } from '../shared/ids.js'
import { groupKey } from '../shared/season-parts.js'
import type {
  ChainEntry,
  ResultItem,
  LocalItem,
  ReleaseCandidate,
  ReleasePreferences,
  SeaDexEntry,
  ResolvedPart,
  ScopedCandidate,
} from './types.js'
import type { PartOutcome, PartRecord, TrackerMode } from '../shared/contracts.js'
import {
  exclusionReason,
  isDownloadable,
  pickBest,
  commonBestRelease,
  orderedPartReleases,
  releaseDict,
} from './matching.js'
import { partOwnership } from './part-ownership.js'
import { listedRelease, scopeTitle } from './season-scope.js'
import { layoutSeasons, type LayoutPart, type SeasonLayout, type SeasonMatch } from './season-layout.js'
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

/** A label keyed record of one value per part, as results save per-part fields. */
const byLabel = <Value>(parts: LayoutPart[], value: (part: LayoutPart) => Value): Record<string, Value> =>
  Object.fromEntries(parts.map(part => [part.label || '', value(part)]))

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
  // The release groups holding every episode of each part, by its label.
  const ownedByLabel = byLabel(parts, part => part.ownership.owned)
  const haveByLabel = byLabel(parts, part => part.ownership.have)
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
    have_by_part: haveByLabel,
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
  // Each part's outcome and SeaDex page, by its place in the layout, and the place of each resolved part.
  const partOutcomes: PartOutcome[] = []
  const partUrls: (string | undefined)[] = []
  const resolvedPlaces: number[] = []
  const partName = (label: string | null) => label || (season ? seasonTag(season) : 'Movie')
  // Reachable mode: a private-tracker release can only be fetched where Prowlarr has an indexer for its tracker.
  const covered = trackerCoverage(settings.coveredTrackers || [])
  const unreachable = (release: ReleaseCandidate) =>
    settings.trackers === 'reachable' && !isDownloadable(release) && !covered(release.tracker)
  /** The private-tracker release each part's target replaced because Prowlarr cannot reach its tracker. */
  const displaced = new Map<ResolvedPart, ReleaseCandidate>()
  for (const [partIndex, part] of parts.entries()) {
    const { label } = part
    const source = catalog.get(part.id)
    if (!source) {
      outcomes.push('missing')
      partOutcomes[partIndex] = 'not_listed'
      unavailableParts.push({ label: partName(label), reason: 'Not listed on SeaDex' })
      continue
    }
    sources.push({ label: label || 'seadex.moe', url: source.url })
    partUrls[partIndex] = source.url
    if (!source.releases.length) {
      outcomes.push('uncovered')
      partOutcomes[partIndex] = 'no_releases'
      unavailableParts.push({ label: partName(label), reason: 'No releases available on SeaDex' })
      continue
    }
    // The releases of the entry's release list that the part lists, each as the season scope gives it to the pick.
    const listedReleases = (scopes[partIndex] || []).flatMap(listed => (listed ? [listed] : []))
    // Public-tracker mode treats a release nobody can fetch without a private-tracker account as unlisted,
    // unless the library already holds it: then it stays listed, so your own release is recognized, but never targeted.
    const publicOnly = settings.trackers === 'public'
    const ownedGroups = new Set(part.ownership.owned.map(groupKey))
    const publicCandidates = publicOnly
      ? listedReleases.filter(({ release }) => isDownloadable(release))
      : listedReleases
    const ownedPrivate = publicOnly
      ? listedReleases.filter(
          ({ release }) => !isDownloadable(release) && ownedGroups.has(groupKey(release.releaseGroup)),
        )
      : []
    if (listedReleases.length && !publicCandidates.length && !ownedPrivate.length) {
      outcomes.push('uncovered')
      partOutcomes[partIndex] = 'private_only'
      unavailableParts.push({ label: partName(label), reason: PRIVATE_ONLY_REASON })
      continue
    }
    const excluded = (candidate: ScopedCandidate, release: Partial<ReleaseCandidate>): ScopedCandidate => ({
      ...candidate,
      release: { ...candidate.release, ...release },
    })
    const withExclusion = (candidate: ScopedCandidate): ScopedCandidate => {
      const { release } = candidate
      const misfit = release.episode_misfit
      if (misfit)
        return excluded(candidate, {
          excluded_by: episodeMisfitReason(release.releaseGroup, season, misfit),
          excluded_kind: 'episode_order',
        })
      const reason = exclusionReason(candidate, preferences)
      return reason ? excluded(candidate, { excluded_by: reason, excluded_kind: 'preferences' }) : candidate
    }
    const eligibleCandidates = (publicCandidates.length ? publicCandidates : ownedPrivate).map(withExclusion)
    // A release whose numbering does not fit is never the target, like any excluded release; another can be.
    let [selected, alternatives] = pickBest(eligibleCandidates, preferences)
    // When the preferences or the episode order exclude every release, SeaDex's own pick still shows what the
    // library holds.
    const blocked = !selected && eligibleCandidates.length > 0
    if (blocked)
      [selected, alternatives] = pickBest(eligibleCandidates, DEFAULT_RELEASE_PREFERENCES, { seadexPick: true })
    if (publicCandidates.length) alternatives = [...alternatives, ...ownedPrivate.map(withExclusion)]
    // Reachable mode: a target Prowlarr cannot fetch gives way to the pick among the releases that can be fetched,
    // public ones and those on a covered tracker: a best-flagged one, or an alternative when none is flagged.
    // Where SeaDex lists nothing else that can be fetched, the target stays.
    let replaced: ScopedCandidate | undefined
    if (selected && !blocked && unreachable(selected.release)) {
      const chosen = selected
      const [replacement] = pickBest(
        eligibleCandidates.filter(candidate => !unreachable(candidate.release)),
        preferences,
      )
      if (replacement) {
        // The same release on a covered tracker is listed as one release with the chosen one. Any other pick
        // leaves the chosen release listed, where it says why it is not the target.
        if (!sameRelease(replacement.release, chosen.release, true))
          replaced = excluded(chosen, {
            excluded_by: unreachableTrackerReason(chosen.release.tracker),
            excluded_kind: 'unreachable_tracker',
          })
        selected = replacement
        alternatives = eligibleCandidates
          .filter(candidate => candidate !== replacement)
          .map(candidate => (candidate === chosen ? replaced || chosen : candidate))
      }
    }
    if (!selected) {
      outcomes.push('uncovered')
      // The entry lists releases, but none holds this part's episodes.
      partOutcomes[partIndex] = 'none_in_scope'
      unavailableParts.push({
        label: partName(label),
        reason: split ? 'No releases available on SeaDex' : 'No release candidates available',
      })
      continue
    }
    resolvedOutcome.push(outcomes.length)
    outcomes.push('resolved')
    partOutcomes[partIndex] = 'listed'
    resolvedPlaces.push(partIndex)
    // Each listed release takes the files its season scope selects, and its bundled specials, which the pick ignored.
    resolved.push({
      label,
      source,
      best: listedRelease(selected),
      alts: alternatives.map(listedRelease),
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
  /** Each part's record, in layout order, with the parts settled by these labels. */
  const partRecords = (settledLabels: readonly string[]): PartRecord[] =>
    parts.map((part, partIndex) => {
      const label = part.label || ''
      const notes = resolved[resolvedPlaces.indexOf(partIndex)]?.source.notes
      return {
        label,
        anilist_id: part.id,
        ...(partUrls[partIndex] ? { url: partUrls[partIndex] } : {}),
        outcome: partOutcomes[partIndex],
        settled: settledLabels.includes(label),
        holders: part.ownership.owned,
        partial_holders: part.ownership.have,
        // The unnamed part is the whole season.
        local_size: label ? part.ownership.size : local.size || 0,
        ...(notes && notes !== '-' ? { notes } : {}),
        ignored: false,
      }
    })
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
      parts: partRecords([]),
      best_group: null,
      best_size: 0,
      releases: [],
    }
  }

  // SeaDex marks its picks as best; an unmarked listing treats the chosen release as its best.
  // A release that gave way in reachable mode was that choice, so it keeps the kind it has in private mode.
  const candidatesOf = (part: ResolvedPart) => [part.best, ...part.alts]
  const isBestKind = (part: ResolvedPart, release: ReleaseCandidate) =>
    release.is_best ||
    (!candidatesOf(part).some(candidate => candidate.is_best) &&
      [part.best, displaced.get(part)].some(
        chosen => chosen && groupKey(release.releaseGroup) === groupKey(chosen.releaseGroup),
      ))
  // Ownership: release group names, corrected by the file sizes of each listed release.
  const ownership = resolved.map(part =>
    partOwnership(
      {
        files: local.files,
        episodeNumbers: part.episodeNumbers,
        wholeSeason: parts.length === 1,
        named: ownedByLabel[part.label || ''] || [],
        partial: haveByLabel[part.label || ''] || [],
      },
      {
        target: part.best,
        alternatives: part.alts,
        blocked: Boolean(part.blocked),
        replacedUnreachable: displaced.has(part),
        isBest: release => isBestKind(part, release),
      },
      { strict: preferences.strict, acceptAlternatives: preferences.accept_alternatives, verify: settings.verify },
    ),
  )
  const settled = ownership.map(part => part.settled)
  common.settled_parts = resolved.flatMap((part, index) => (settled[index] ? [part.label || ''] : []))
  // A part whose releases the preferences all exclude has nothing to offer unless the library already settles it.
  // When SeaDex's own pick is excluded for its episode numbering, the better release still exists: the part keeps
  // its upgrade, and having no release to offer keeps it from being wanted.
  const dormant = resolved.map(
    (part, index) => Boolean(part.blocked) && !settled[index] && !releaseForbidden(part.best),
  )
  resolved.forEach((part, index) => {
    if (!dormant[index]) return
    outcomes[resolvedOutcome[index]] = 'uncovered'
    partOutcomes[resolvedPlaces[index]] = 'outside_preferences'
    unavailableParts.push({ label: partName(part.label), reason: PREFERENCE_BLOCKED_REASON })
  })
  notePrivateOnly()
  common.parts = partRecords(common.settled_parts)
  // A part listed with an owned batch first still lists its target, and as its copy with a torrent.
  const listReleases = (part: ResolvedPart, primary: ReleaseCandidate) => {
    const owned = ownership[resolved.indexOf(part)]
    const others = primary === part.best ? part.alts : [part.best, ...part.alts]
    return orderedPartReleases(primary, others).map(([, release]) =>
      releaseDict(isBestKind(part, release) ? 'best' : 'alt', release, part.label, part.source.url, {
        // A private-tracker release is never a public-tracker mode target, even when it is all the library holds.
        // Nor is the release Prowlarr cannot reach, whose place another release took.
        target:
          !part.blocked &&
          release !== displaced.get(part) &&
          sameRelease(release, part.best, true) &&
          (settings.trackers !== 'public' || isDownloadable(release)),
        ownership: owned.ownership(release),
      }),
    )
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
  const activeOwned = resolved.flatMap((_, index) => (dormant[index] ? [] : [ownership[index].heldGroups]))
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
