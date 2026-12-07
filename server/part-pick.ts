import { groupKey } from '../shared/season-parts.js'
import type { PartOutcome } from '../shared/contracts.js'
import { isDownloadable, releaseForbidden, type Ownership } from '../shared/download-plan.js'
import { episodeMisfitReason } from '../shared/episode-order.js'
import { releaseComparison, sameRelease } from '../shared/releases.js'
import { trackerCoverage } from '../shared/send-routes.js'
import { DEFAULT_RELEASE_PREFERENCES, unreachableTrackerReason } from '../shared/settings.js'
import type { AssessmentSettings } from './assessment.js'
import { partOwnership, type PartHoldings } from './part-ownership.js'
import { listedRelease, scopeHashes } from './season-scope.js'
import type { Release, ReleaseCandidate, ReleasePreferences, ScopedCandidate, SeaDexEntry } from './types.js'

/** One part of a season to pick a target for. */
export interface PartToPick {
  label: string | null
  /** The part's SeaDex entry; undefined when SeaDex has none. */
  entry: SeaDexEntry | undefined
  /** The releases of the entry's release list that the part lists, as the season scope gives them, in the entry's order. */
  candidates: readonly ScopedCandidate[]
  /** What the library holds of the part (`seasonHoldings`). */
  holdings: PartHoldings
}

/** What every part of one Sonarr season is picked with. */
export interface SeasonPick {
  season: number
  settings: AssessmentSettings
}

/** A part SeaDex offers nothing to pick from: not listed, no releases, private only, or none for this part. */
export interface UnpickedPart {
  picked: false
  label: string | null
  outcome: Exclude<PartOutcome, 'listed' | 'outside_preferences'>
  /** The part's SeaDex page, when SeaDex has an entry for it. */
  url?: string
}

/**
 * A part with releases to judge: its target, or SeaDex's own pick when every release is excluded, with ownership and
 * settlement. A part whose releases the preferences all exclude, and that the library does not settle, is outside
 * preferences: it still lists its releases, but offers none.
 */
export interface PickedPart {
  picked: true
  label: string | null
  outcome: 'listed' | 'outside_preferences'
  url: string
  /** SeaDex's notes for the part; absent when SeaDex gives none. */
  notes?: string
  /** The part's target, or SeaDex's own pick when `blocked`; as the part's season scope lists it. */
  target: ReleaseCandidate
  /** The part's other listed releases, exclusions marked, as its season scope lists them. */
  alternatives: ReleaseCandidate[]
  /** The release preferences or the episode order exclude every release of the part. */
  blocked: boolean
  /** The part is a settled part. */
  settled: boolean
  /** The release groups the library holds the part by, once their files are compared, in lower case. */
  heldGroups: ReadonlySet<string>
  /**
   * The part's release rows, its target first. Given the season's shared batch, which the library holds for every
   * part, the part's own copy of the batch comes first instead and the target follows among the rest.
   */
  rows(sharedBatch?: ReleaseCandidate): Release[]
}

export type PartPick = UnpickedPart | PickedPart

/**
 * Picks one part's target among the releases its SeaDex entry lists, and judges the ownership of each of them from
 * what the library holds of the part.
 */
export function pickPart(
  { label, entry, candidates, holdings }: PartToPick,
  { season, settings }: SeasonPick,
): PartPick {
  if (!entry) return { picked: false, label, outcome: 'not_listed' }
  const { url } = entry
  if (!entry.releases.length) return { picked: false, label, outcome: 'no_releases', url }
  // A movie is a single file, so a per-episode size limit says nothing about it.
  const preferences = season === 0 ? { ...settings.preferences, max_episode_gb: 0 } : settings.preferences
  // Public-tracker mode treats a release nobody can fetch without a private-tracker account as unlisted,
  // unless the library already holds it: then it stays listed, so your own release is recognized, but never targeted.
  const publicOnly = settings.trackers === 'public'
  const ownedGroups = new Set(holdings.named.map(groupKey))
  const publicCandidates = publicOnly ? candidates.filter(({ release }) => isDownloadable(release)) : candidates
  const ownedPrivate = publicOnly
    ? candidates.filter(({ release }) => !isDownloadable(release) && ownedGroups.has(groupKey(release.releaseGroup)))
    : []
  if (candidates.length && !publicCandidates.length && !ownedPrivate.length)
    return { picked: false, label, outcome: 'private_only', url }
  const excludes = preferenceExclusion(preferences)
  const withExclusion = (candidate: ScopedCandidate): ScopedCandidate => {
    const { release } = candidate
    const misfit = release.episode_misfit
    if (misfit)
      return excluded(candidate, {
        excluded_by: episodeMisfitReason(release.releaseGroup, season, misfit),
        excluded_kind: 'episode_order',
      })
    const reason = excludes(candidate)
    return reason ? excluded(candidate, { excluded_by: reason, excluded_kind: 'preferences' }) : candidate
  }
  const eligibleCandidates = (publicCandidates.length ? publicCandidates : ownedPrivate).map(withExclusion)
  // A release whose numbering does not fit is never the target, like any excluded release; another can be.
  let [selected, alternatives] = pickBest(eligibleCandidates, preferences, { excludes })
  // When the preferences or the episode order exclude every release, SeaDex's own pick still shows what the
  // library holds.
  const blocked = !selected && eligibleCandidates.length > 0
  if (blocked)
    [selected, alternatives] = pickBest(eligibleCandidates, DEFAULT_RELEASE_PREFERENCES, { seadexPick: true })
  if (publicCandidates.length) alternatives = [...alternatives, ...ownedPrivate.map(withExclusion)]
  // Reachable mode: a private-tracker release can only be fetched where Prowlarr has an indexer for its tracker. A
  // target Prowlarr cannot fetch gives way to the pick among the releases that can be fetched, public ones and those
  // on a covered tracker: a best-flagged one, or an alternative when none is flagged. Where SeaDex lists nothing else
  // that can be fetched, the target stays.
  const covered = trackerCoverage(settings.coveredTrackers || [])
  const unreachable = (release: ReleaseCandidate) =>
    settings.trackers === 'reachable' && !isDownloadable(release) && !covered(release.tracker)
  let replaced: ScopedCandidate | undefined
  if (selected && !blocked && unreachable(selected.release)) {
    const chosen = selected
    const [replacement] = pickBest(
      eligibleCandidates.filter(candidate => !unreachable(candidate.release)),
      preferences,
      { excludes },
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
  // The entry lists releases, but none holds this part's episodes.
  if (!selected) return { picked: false, label, outcome: 'none_in_scope', url }

  // Each listed release takes the files its season scope selects, and its bundled specials, which the pick ignored.
  const target = listedRelease(selected)
  const alts = alternatives.map(listedRelease)
  /** The private-tracker release the target replaced because Prowlarr cannot reach its tracker. */
  const displaced = replaced ? alts[alternatives.indexOf(replaced)] : undefined
  const candidatesOfPart = [target, ...alts]
  // The part's releases are compared with one another again for every row.
  const same = releaseComparison()
  // SeaDex marks its picks as best; an unmarked listing treats the chosen release as its best.
  // A release that gave way in reachable mode was that choice, so it keeps the kind it has in private mode.
  const anyMarkedBest = candidatesOfPart.some(candidate => candidate.is_best)
  const isBestKind = (release: ReleaseCandidate) =>
    release.is_best ||
    (!anyMarkedBest &&
      [target, displaced].some(chosen => chosen && groupKey(release.releaseGroup) === groupKey(chosen.releaseGroup)))
  // Ownership: release group names, corrected by the file sizes of each listed release.
  const owned = partOwnership(
    holdings,
    { target, alternatives: alts, blocked, replacedUnreachable: Boolean(replaced), isBest: isBestKind },
    { strict: preferences.strict, acceptAlternatives: preferences.accept_alternatives, verify: settings.verify },
  )
  // A part whose releases the preferences all exclude has nothing to offer unless the library already settles it.
  // When SeaDex's own pick is excluded for its episode numbering, the better release still exists: the part keeps
  // its upgrade, and having no release to offer keeps it from being wanted.
  const dormant = blocked && !owned.settled && !releaseForbidden(target)
  const rows = (sharedBatch?: ReleaseCandidate): Release[] => {
    // A part listed with an owned batch first still lists its target, and as its copy with a torrent.
    const primary = sharedBatch
      ? candidatesOfPart.find(candidate => same(candidate, sharedBatch)) || sharedBatch
      : target
    const others = primary === target ? alts : [target, ...alts]
    return distinctReleases(primary, others, same).map(release =>
      releaseDict(isBestKind(release) ? 'best' : 'alt', release, label, url, {
        // A private-tracker release is never a public-tracker mode target, even when it is all the library holds.
        // Nor is the release Prowlarr cannot reach, whose place another release took.
        target:
          !blocked && release !== displaced && same(release, target, true) && (!publicOnly || isDownloadable(release)),
        ownership: owned.ownership(release),
      }),
    )
  }
  return {
    picked: true,
    label,
    outcome: dormant ? 'outside_preferences' : 'listed',
    url,
    ...(entry.notes ? { notes: entry.notes } : {}),
    target,
    alternatives: alts,
    blocked,
    settled: owned.settled,
    heldGroups: owned.heldGroups,
    rows,
  }
}

/**
 * Whether `copy` is listed in place of `listed`, another copy of the same release: a copy that fits the series'
 * episode order before one that does not, as a torrent holding more than the season can number it another way, and
 * then a copy with a torrent before one without. The results loader keeps saved listings to the same rule.
 */
export function replacesCopy(
  copy: { excluded_kind?: ReleaseCandidate['excluded_kind'] },
  listed: { excluded_kind?: ReleaseCandidate['excluded_kind'] },
  hasTorrent: { copy: boolean; listed: boolean },
): boolean {
  if (releaseForbidden(copy) !== releaseForbidden(listed)) return releaseForbidden(listed)
  return hasTorrent.copy && !hasTorrent.listed
}

const excluded = (candidate: ScopedCandidate, release: Partial<ReleaseCandidate>): ScopedCandidate => ({
  ...candidate,
  release: { ...candidate.release, ...release },
})

/** A group or tracker name as the preferences compare it: trimmed and in lower case. A missing name is empty. */
const nameKey = (name: unknown): string =>
  String(name || '')
    .trim()
    .toLowerCase()

/** Why the saved preferences never target a candidate, judged on what its part takes of it; undefined when they allow it. */
type PreferenceExclusion = (candidate: ScopedCandidate) => string | undefined

/** The preferences' exclusion, with their ignored groups and trackers read once for every candidate it judges. */
function preferenceExclusion(preferences: ReleasePreferences): PreferenceExclusion {
  const groups = new Set(preferences.ignored_groups.map(nameKey))
  const trackers = new Set(preferences.ignored_trackers.map(nameKey))
  return ({ release, facts }) => {
    if (groups.has(nameKey(release.releaseGroup))) return 'Ignored release group'
    if (trackers.has(nameKey(release.tracker))) return 'Ignored tracker'
    if (preferences.max_episode_gb > 0 && facts.episode_bytes > preferences.max_episode_gb * 1024 ** 3)
      return `Over ${preferences.max_episode_gb} GB per episode`
    return undefined
  }
}

/**
 * Chooses the target among the releases one part lists of its SeaDex entry's release list, compared on what the part
 * takes of them (their `facts`): a release holding every episode of the part before one lacking some, then a torrent
 * over none, then the size of the part's files.
 * With the default preferences this is the largest best release whose numbering fits the series.
 * Returns no target, but every candidate, when the preferences or the episode order exclude them all.
 * `seadexPick` asks for SeaDex's own pick instead, which looks at no exclusion at all. `excludes` is the
 * preferences' exclusion, where the caller has it already.
 */
function pickBest(
  candidates: ScopedCandidate[],
  preferences: ReleasePreferences,
  { seadexPick = false, excludes }: { seadexPick?: boolean; excludes?: PreferenceExclusion } = {},
): [ScopedCandidate | null, ScopedCandidate[]] {
  if (!candidates.length) return [null, []]
  // Excluded releases still decide whether SeaDex flags any release as best, so an alternative never stands in
  // for an excluded best release unless alternatives are accepted.
  const anyFlagged = candidates.some(candidate => candidate.release.is_best)
  const countsAsBest = (candidate: ScopedCandidate) => candidate.release.is_best || !anyFlagged
  const exclusion = seadexPick ? null : (excludes ?? preferenceExclusion(preferences))
  let pool = candidates.filter(
    candidate =>
      (!exclusion || (!releaseForbidden(candidate.release) && !exclusion(candidate))) &&
      (countsAsBest(candidate) || preferences.accept_alternatives),
  )
  if (!pool.length) return [null, [...candidates]]
  if (preferences.dual_audio && pool.some(candidate => candidate.release.dual_audio))
    pool = pool.filter(candidate => candidate.release.dual_audio)
  if (pool.some(countsAsBest)) pool = pool.filter(countsAsBest)
  const complete = pool.filter(candidate => candidate.facts.complete)
  if (complete.length) pool = complete
  const downloadable = pool.filter(candidate => isDownloadable(candidate.release))
  const selectedPool = downloadable.length ? downloadable : pool
  const pickedSize = (candidate: ScopedCandidate) => candidate.facts.size
  // An unknown size never wins as the smallest release.
  const beats =
    preferences.size === 'smallest'
      ? (candidate: ScopedCandidate, best: ScopedCandidate) =>
          (pickedSize(candidate) || Infinity) < (pickedSize(best) || Infinity)
      : (candidate: ScopedCandidate, best: ScopedCandidate) => (pickedSize(candidate) || 0) > (pickedSize(best) || 0)
  const chosen = selectedPool.reduce((best, candidate) => (beats(candidate, best) ? candidate : best))
  return [chosen, candidates.filter(candidate => candidate !== chosen)]
}

/**
 * The distinct releases of one part, the first one first. Copies of one release on several trackers collapse into
 * the downloadable copy, unless that one does not fit the series' episode order; a group's other releases stay listed.
 */
function distinctReleases(
  first: ReleaseCandidate,
  others: ReleaseCandidate[],
  same: typeof sameRelease,
): ReleaseCandidate[] {
  const listings: ReleaseCandidate[] = []
  for (const release of [first, ...others]) {
    const index = listings.findIndex(listing => same(listing, release, true))
    if (index < 0) listings.push(release)
    else if (
      replacesCopy(release, listings[index], {
        copy: isDownloadable(release),
        listed: isDownloadable(listings[index]),
      })
    )
      listings[index] = release
  }
  return listings
}

/** A listed release as the season result carries it. */
function releaseDict(
  kind: 'best' | 'alt',
  release: ReleaseCandidate,
  part: string | null,
  url: string,
  flags: { target: boolean; ownership: Ownership },
): Release {
  const result: Release = {
    kind,
    releaseGroup: release.releaseGroup,
    tracker: release.tracker,
    quality: release.quality,
    tags: release.tags || [],
    dual_audio: Boolean(release.dual_audio),
    size: release.size || 0,
    // A torrent the season scope takes no file of is no source of the season's download.
    info_hashes: scopeHashes(release),
    torrent_available: false,
  }
  result.torrent_available = result.info_hashes.length > 0
  if (part) result.part = part
  if (url) result.url = url
  if (release.tracker_url) result.tracker_url = release.tracker_url
  if (release.selected_files?.length) result.selected_files = [...release.selected_files]
  if (release.bundled_specials?.length)
    result.bundled_specials = release.bundled_specials.map(special => ({ ...special }))
  if (release.torrent_files?.length) result.torrent_files = release.torrent_files
  if (!result.torrent_available && release.private_sources?.length) result.private_sources = release.private_sources
  if (flags.target) result.target = true
  if (flags.ownership !== 'none') result.ownership = flags.ownership
  if (release.excluded_by) result.excluded_by = release.excluded_by
  if (release.excluded_by && release.excluded_kind) result.excluded_kind = release.excluded_kind
  if (release.excluded_by && release.episode_misfit) result.episode_misfit = { ...release.episode_misfit }
  return result
}
