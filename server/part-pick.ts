import { groupKey } from '../shared/season-parts.js'
import type { PartOutcome } from '../shared/contracts.js'
import { isDownloadable, releaseForbidden, type Ownership } from '../shared/download-plan.js'
import { episodeMisfitReason } from '../shared/episode-order.js'
import { releaseComparison, sameEpisodes } from '../shared/releases.js'
import { trackerCoverage, trackerKey } from '../shared/send-routes.js'
import { DEFAULT_RELEASE_PREFERENCES, unreachableTrackerReason } from '../shared/settings.js'
import type { AssessmentSettings } from './assessment.js'
import { applyEpisodeTargets } from './episode-targets.js'
import { episodeOwnership, partOwnership, type PartHoldings, type Stretch } from './part-ownership.js'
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
  /** The part's episodes no listed release covers, where every release's season scope says which it holds. */
  uncoveredEpisodes: number[]
  /**
   * The part's release rows, its target first. Given the season's shared batch, which the library holds for every
   * part, the part's own copy of the batch comes first instead and the target follows among the rest.
   */
  rows(sharedBatch?: ReleaseCandidate): Release[]
}

export type PartPick = UnpickedPart | PickedPart

/**
 * Picks the targets for one part's stretches and judges ownership of each release from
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
  const episodes = holdings.episodes || []
  const covered = (candidate: ScopedCandidate) => coveredEpisodes(episodes, candidate.scope?.missing_episodes)
  const checkPrivate = publicOnly && holdings.episodesByGroup ? episodeOwnership(holdings, settings.verify) : undefined
  const ownedGroups = new Set(holdings.named.map(groupKey))
  const hasPublic = publicOnly && candidates.some(other => isDownloadable(other.release))
  const listed = candidates.filter(candidate => {
    if (!publicOnly || isDownloadable(candidate.release)) return true
    if (!checkPrivate || !episodes.length) return ownedGroups.has(groupKey(candidate.release.releaseGroup))
    const expected = covered(candidate) ?? new Set(episodes)
    const held = checkPrivate(candidate.release, expected, candidate.scope?.episode_files).held
    return held.size > 0 && (held.size === expected.size || hasPublic)
  })
  if (candidates.length && !listed.length) return { picked: false, label, outcome: 'private_only', url }
  if (!listed.length) return { picked: false, label, outcome: 'none_in_scope', url }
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
  const scoped = listed.map(withExclusion)
  const reachable = trackerCoverage(settings.coveredTrackers || [])
  const unreachable = ({ release }: ScopedCandidate) =>
    settings.trackers === 'reachable' && !isDownloadable(release) && !reachable(release.tracker)
  const same = releaseComparison()

  // Use one ranking for the whole part and each stretch. An owned private release stays visible in public
  // mode, but can never displace a public choice. A blocked choice only explains what SeaDex lists.
  function choose(pool: ScopedCandidate[]) {
    const selectable = publicOnly ? pool.filter(candidate => isDownloadable(candidate.release)) : pool
    const eligible = selectable.length ? selectable : pool
    const preferred = pickBest(eligible, preferences, { excludes })
    const fetchable = preferred && unreachable(preferred) ? eligible.filter(candidate => !unreachable(candidate)) : []
    const replacement = pickBest(fetchable, preferences, { excludes, standIn: true })
    // The target gives way, and with it every best release out of reach, which bulk download would offer otherwise.
    const displaced =
      replacement && preferred && !same(replacement.release, preferred.release, true)
        ? eligible.filter(
            candidate =>
              candidate === preferred ||
              (candidate.release.is_best && !candidate.release.excluded_by && unreachable(candidate)),
          )
        : []
    const selected = replacement ?? preferred ?? pickBest(eligible, DEFAULT_RELEASE_PREFERENCES, { seadexPick: true })!
    return { selected, displaced, blocked: !preferred }
  }

  const episodesByCandidate = new Map(scoped.map(candidate => [candidate, covered(candidate)]))
  const uncoveredEpisodes: number[] = []
  const stretches: { episodes: number[]; pool: ScopedCandidate[]; choice: ReturnType<typeof choose> }[] = []
  if ([...episodesByCandidate.values()].some(set => set && set.size < episodes.length)) {
    for (const episode of episodes) {
      const pool = scoped.filter(candidate => episodesByCandidate.get(candidate)?.has(episode) ?? true)
      if (!pool.length) {
        uncoveredEpisodes.push(episode)
        continue
      }
      const previous = stretches.at(-1)
      if (
        previous?.episodes.at(-1) === episode - 1 &&
        previous.pool.length === pool.length &&
        pool.every((candidate, i) => previous.pool[i] === candidate)
      )
        previous.episodes.push(episode)
      else stretches.push({ episodes: [episode], pool, choice: choose(pool) })
    }
  }

  // The first eligible stretch leads the listing if the whole-part ranking has no target.
  const whole = choose(scoped)
  const choice = whole.blocked ? (stretches.find(stretch => !stretch.choice.blocked)?.choice ?? whole) : whole
  const { selected, blocked } = choice
  // A tracker can be unreachable for one stretch and the only option for another.
  const picks = stretches.length ? stretches.map(stretch => stretch.choice) : [whole]
  const displacedOnly = new Set(picks.flatMap(pick => pick.displaced))
  for (const pick of picks) if (!pick.blocked) displacedOnly.delete(pick.selected)
  const releases = new Map(
    scoped.map(candidate => {
      const listed = displacedOnly.has(candidate)
        ? excluded(candidate, {
            excluded_by: unreachableTrackerReason(candidate.release.tracker),
            excluded_kind: 'unreachable_tracker',
          })
        : candidate
      return [candidate, listedRelease(listed)]
    }),
  )
  const releaseOf = (candidate: ScopedCandidate) => releases.get(candidate)!
  const target = releaseOf(selected)
  const alts = scoped.filter(candidate => candidate !== selected).map(releaseOf)
  const candidatesOfPart = [target, ...alts]
  const coveredBy = new Map(scoped.map(candidate => [releaseOf(candidate), episodesByCandidate.get(candidate)]))
  const scopes = new Map(scoped.map(candidate => [releaseOf(candidate), candidate.scope]))
  const all = new Set(episodes)
  // Matching video files only identify tracker copies when both listings cover the same episodes.
  const sameListing = (left: ReleaseCandidate, right: ReleaseCandidate) => {
    if (left === right) return true
    if (!same(left, right, true)) return false
    const a = coveredBy.get(left) ?? all
    const b = coveredBy.get(right) ?? all
    return sameEpisodes(a, b)
  }
  // Where no release is marked best, the pick stands in, as does the release it replaced in reachable mode.
  function bestOf(pool: ScopedCandidate[], pick: ReturnType<typeof choose>) {
    const marked = pool.filter(candidate => candidate.release.is_best)
    const best = new Set((marked.length ? marked : [pick.selected, ...pick.displaced]).map(releaseOf))
    // A held private best can settle its episodes alongside the public pick when no public best exists.
    if (
      publicOnly &&
      !marked.some(candidate => isDownloadable(candidate.release)) &&
      isDownloadable(pick.selected.release)
    )
      best.add(releaseOf(pick.selected))
    return (release: ReleaseCandidate) => best.has(release)
  }
  const isBestKind = bestOf(scoped, choice)
  const choices = stretches.map(({ episodes, pool, choice: pick }): Stretch => ({
    episodes,
    target: pick.blocked ? undefined : releaseOf(pick.selected),
    isBest: bestOf(pool, pick),
    dormant: pick.blocked && !releaseForbidden(pick.selected.release),
  }))
  // Ownership: release group names, corrected by the file sizes of each listed release.
  const owned = partOwnership(
    holdings,
    {
      target,
      alternatives: alts,
      blocked,
      isBest: isBestKind,
      covered: release => coveredBy.get(release),
      episodeFiles: release => scopes.get(release)?.episode_files,
      sameListing,
      ...(choices.length ? { stretches: choices } : {}),
    },
    { strict: preferences.strict, acceptAlternatives: preferences.accept_alternatives, verify: settings.verify },
  )
  // A part whose releases the preferences all exclude has nothing to offer unless the library already settles it.
  // When SeaDex's own pick is excluded for its episode numbering, the better release still exists: the part keeps
  // its upgrade, and having no release to offer keeps it from being wanted.
  const dormant =
    !owned.settled &&
    (choices.length ? choices.every(stretch => stretch.dormant) : blocked && !releaseForbidden(target))
  const unsettled = owned.episodes?.unsettled.size ?? 0
  // A rescan also needs the held episodes after the final import settles a mixed part.
  const evidence = owned.episodes
  const perEpisode =
    choices.length > 0 ||
    (unsettled > 0 && unsettled < episodes.length) ||
    (evidence &&
      candidatesOfPart.some(release => {
        const count = evidence.held(release).size
        return count > 0 && count < episodes.length
      }))
  const targets = choices.length
    ? choices
    : [
        {
          episodes,
          target: blocked ? undefined : target,
          isBest: isBestKind,
          dormant,
        },
      ]
  const rows = (sharedBatch?: ReleaseCandidate): Release[] => {
    // A part listed with an owned batch first still lists its target, and as its copy with a torrent.
    const primary = sharedBatch
      ? candidatesOfPart.find(candidate => same(candidate, sharedBatch)) || sharedBatch
      : target
    const others = primary === target ? alts : [target, ...alts]
    const options = distinctReleases(primary, others, sameListing).map(release => ({
      candidate: release,
      scope: scopes.get(release),
      publicOnly,
      covered: coveredBy.get(release) ?? all,
      row: releaseDict(isBestKind(release) ? 'best' : 'alt', release, label, url, {
        // A private-tracker release is never a public-tracker mode target, even when it is all the library holds.
        // Nor is the release Prowlarr cannot reach, whose place another release took.
        target:
          !release.excluded_by &&
          targets.some(choice => choice.target && sameListing(release, choice.target)) &&
          (!publicOnly || isDownloadable(release)),
        ownership: owned.ownership(release),
      }),
    }))
    if (perEpisode) applyEpisodeTargets(options, targets, holdings, owned, sameListing)
    return options.map(option => option.row)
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
    uncoveredEpisodes,
    rows,
  }
}

/**
 * A release's covered episodes: the part's episodes its season scope holds, where the scope says which it lacks.
 * Undefined, as covering the whole part, where the part's episodes or the release's missing episodes are not known.
 */
function coveredEpisodes(
  episodes: readonly number[] | undefined,
  missing: readonly number[] | undefined,
): ReadonlySet<number> | undefined {
  if (!episodes?.length || !missing) return undefined
  const lacking = new Set(missing)
  return new Set(episodes.filter(episode => !lacking.has(episode)))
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

/** Why the saved preferences never target a candidate, judged on what its part takes of it; undefined when they allow it. */
type PreferenceExclusion = (candidate: ScopedCandidate) => string | undefined

/** The preferences' exclusion, with their ignored groups and trackers read once for every candidate it judges. */
function preferenceExclusion(preferences: ReleasePreferences): PreferenceExclusion {
  // Group names compare as release groups do, and trackers as trackers are matched. A missing name is empty.
  const groups = new Set(preferences.ignored_groups.map(group => groupKey(group || '')))
  const trackers = new Set(preferences.ignored_trackers.map(trackerKey))
  return ({ release, facts }) => {
    if (groups.has(groupKey(release.releaseGroup || ''))) return 'Ignored release group'
    if (trackers.has(trackerKey(release.tracker))) return 'Ignored tracker'
    if (preferences.max_episode_gb > 0 && facts.episode_bytes > preferences.max_episode_gb * 1024 ** 3)
      return `Over ${preferences.max_episode_gb} GB per episode`
    return undefined
  }
}

/**
 * Chooses a target for a part or stretch. Only eligible releases compete: alternatives only when they are accepted,
 * or where dual audio is preferred and no eligible best release has it. After any dual-audio preference, prefer a
 * complete release, then a best flag, a public torrent and finally the preferred size for the part. When the smallest
 * release is preferred, an accepted alternative that is smaller than the best release and holds as many episodes
 * competes with it, as if it were marked best too.
 * Returns no target when the preferences or the episode order exclude them all.
 * `seadexPick` asks for SeaDex's own pick instead, which looks at no exclusion at all. `standIn` lets an alternative
 * stand in where no best release is eligible, as for a target that cannot be fetched. `excludes` is the preferences'
 * exclusion, where the caller has it already.
 */
function pickBest(
  candidates: ScopedCandidate[],
  preferences: ReleasePreferences,
  {
    seadexPick = false,
    standIn = false,
    excludes,
  }: { seadexPick?: boolean; standIn?: boolean; excludes?: PreferenceExclusion } = {},
): ScopedCandidate | null {
  if (!candidates.length) return null
  // Excluded releases still decide whether SeaDex flags any release as best, so an alternative never stands in
  // for an excluded best release unless alternatives are accepted, dual audio asks for it or the caller does.
  const anyFlagged = candidates.some(candidate => candidate.release.is_best)
  const countsAsBest = (candidate: ScopedCandidate) => candidate.release.is_best || !anyFlagged
  const exclusion = seadexPick ? null : (excludes ?? preferenceExclusion(preferences))
  const allowed = candidates.filter(
    candidate => !exclusion || (!releaseForbidden(candidate.release) && !exclusion(candidate)),
  )
  let pool = allowed.filter(candidate => countsAsBest(candidate) || preferences.accept_alternatives)
  if (preferences.dual_audio) {
    const dual = (from: ScopedCandidate[]) => from.filter(candidate => candidate.release.dual_audio)
    const preferred = dual(pool).length ? dual(pool) : dual(allowed)
    if (preferred.length) pool = preferred
  }
  if (!pool.length && standIn) pool = allowed
  if (!pool.length) return null
  const complete = pool.filter(candidate => candidate.facts.complete)
  if (complete.length) pool = complete
  const pickedSize = (candidate: ScopedCandidate) => candidate.facts.size
  // An unknown size never wins as the smallest release.
  const beats =
    preferences.size === 'smallest'
      ? (candidate: ScopedCandidate, best: ScopedCandidate) =>
          (pickedSize(candidate) || Infinity) < (pickedSize(best) || Infinity)
      : (candidate: ScopedCandidate, best: ScopedCandidate) => (pickedSize(candidate) || 0) > (pickedSize(best) || 0)
  const lead = (from: ScopedCandidate[]) => {
    const downloadable = from.filter(candidate => isDownloadable(candidate.release))
    return (downloadable.length ? downloadable : from).reduce((best, candidate) =>
      beats(candidate, best) ? candidate : best,
    )
  }
  const flagged = pool.filter(countsAsBest)
  if (!flagged.length) return lead(pool)
  const best = lead(flagged)
  if (preferences.size !== 'smallest') return best
  // Only a release that really is smaller may lead the best one: not a larger one for its public torrent, nor one
  // that is smaller for holding fewer episodes.
  const holdsAsMuch = ({ facts }: ScopedCandidate) => facts.complete || facts.file_count >= best.facts.file_count
  return lead(pool.filter(candidate => countsAsBest(candidate) || (holdsAsMuch(candidate) && beats(candidate, best))))
}

/**
 * The distinct releases of one part, the first one first. Copies with the same covered episodes collapse into
 * the downloadable copy, unless that one does not fit the series' episode order; a group's other releases stay listed.
 */
function distinctReleases(
  first: ReleaseCandidate,
  others: ReleaseCandidate[],
  same: (left: ReleaseCandidate, right: ReleaseCandidate) => boolean,
): ReleaseCandidate[] {
  const listings: ReleaseCandidate[] = []
  for (const release of [first, ...others]) {
    const index = listings.findIndex(listing => same(listing, release))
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
