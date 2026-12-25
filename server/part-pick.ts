import { groupKey } from '../shared/season-parts.js'
import type { PartOutcome, PrivateSource } from '../shared/contracts.js'
import { isDownloadable, releaseForbidden, type Ownership } from '../shared/download-plan.js'
import type { ListedFile, TorrentFiles } from '../shared/file-summaries.js'
import { episodeMisfitReason } from '../shared/episode-order.js'
import { releaseComparison } from '../shared/releases.js'
import { trackerCoverage, trackerKey } from '../shared/send-routes.js'
import { DEFAULT_RELEASE_PREFERENCES, unreachableTrackerReason } from '../shared/settings.js'
import type { AssessmentSettings } from './assessment.js'
import { episodeCuts } from './episode-cuts.js'
import { applyEpisodeTargets } from './episode-targets.js'
import { partOwnership, type HeldCandidate, type PartHoldings, type Stretch } from './part-ownership.js'
import { listedRelease, scopeHashes } from './season-scope.js'
import type { Release, ReleaseCandidate, ReleasePreferences, ScopedCandidate, SeaDexEntry } from './types.js'

export interface PartToPick {
  label: string | null
  entry: SeaDexEntry | undefined
  candidates: readonly ScopedCandidate[]
  holdings: PartHoldings
}

export interface SeasonPick {
  season: number
  settings: AssessmentSettings
}

export interface UnpickedPart {
  picked: false
  label: string | null
  outcome: Exclude<PartOutcome, 'listed' | 'outside_preferences'>
  url?: string
}

export interface PickedPart {
  picked: true
  label: string | null
  outcome: 'listed' | 'outside_preferences'
  url: string
  notes?: string
  target: ReleaseCandidate
  alternatives: ReleaseCandidate[]
  blocked: boolean
  settled: boolean
  heldGroups: ReadonlySet<string>
  uncoveredEpisodes: number[]
  rows(sharedBatch?: ReleaseCandidate): Release[]
}

export type PartPick = UnpickedPart | PickedPart

export function pickPart(
  { label, entry, candidates, holdings }: PartToPick,
  { season, settings }: SeasonPick,
): PartPick {
  if (!entry) return { picked: false, label, outcome: 'not_listed' }
  const { url } = entry
  if (!entry.releases.length) return { picked: false, label, outcome: 'no_releases', url }
  const preferences = season === 0 ? { ...settings.preferences, max_episode_gb: 0 } : settings.preferences
  // Public-tracker mode treats a release nobody can fetch without a private-tracker account as unlisted,
  // unless the library already holds it: then it stays listed, so your own release is recognized, but never targeted.
  const publicOnly = settings.trackers === 'public'
  const episodes = holdings.episodes || []
  const ownership = partOwnership(holdings, settings.verify)
  const listed = publicOnly ? ownership.listedInPublicMode(candidates) : [...candidates]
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

  const episodesByCandidate = new Map(scoped.map(candidate => [candidate, ownership.covered(candidate)]))
  const heldPrivate = new Map(
    scoped
      .filter(candidate => publicOnly && !isDownloadable(candidate.release))
      .map(candidate => [candidate, ownership.held(candidate)]),
  )
  const poolOf = (episode: number) => {
    const covering = scoped.filter(candidate => episodesByCandidate.get(candidate)!.has(episode))
    return covering.every(candidate => heldPrivate.has(candidate))
      ? covering.filter(candidate => heldPrivate.get(candidate)!.has(episode))
      : covering
  }
  const uncoveredEpisodes: number[] = []
  const stretches: { episodes: number[]; pool: ScopedCandidate[]; choice: ReturnType<typeof choose> }[] = []
  if ([...episodesByCandidate.values()].some(covered => covered.size < episodes.length)) {
    for (const episode of episodes) {
      const pool = poolOf(episode)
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

  const whole = choose(scoped)
  const choice = whole.blocked ? (stretches.find(stretch => !stretch.choice.blocked)?.choice ?? whole) : whole
  const { selected, blocked } = choice
  const picks = stretches.length ? stretches.map(stretch => stretch.choice) : [whole]
  const displacedOnly = new Set(picks.flatMap(pick => pick.displaced))
  for (const pick of picks) if (!pick.blocked) displacedOnly.delete(pick.selected)
  const finalized = new Map(
    scoped.map(candidate => {
      const marked = displacedOnly.has(candidate)
        ? excluded(candidate, {
            excluded_by: unreachableTrackerReason(candidate.release.tracker),
            excluded_kind: 'unreachable_tracker',
          })
        : candidate
      return [candidate, { ...marked, release: listedRelease(marked) }]
    }),
  )
  const listedOf = (candidate: ScopedCandidate) => finalized.get(candidate)!
  const target = listedOf(selected)
  const alts = scoped.filter(candidate => candidate !== selected).map(listedOf)
  const candidatesOfPart = [target, ...alts]
  function bestOf(pool: ScopedCandidate[], pick: ReturnType<typeof choose>) {
    const marked = pool.filter(candidate => candidate.release.is_best)
    const best = new Set<HeldCandidate>((marked.length ? marked : [pick.selected, ...pick.displaced]).map(listedOf))
    if (
      publicOnly &&
      !marked.some(candidate => isDownloadable(candidate.release)) &&
      isDownloadable(pick.selected.release)
    )
      best.add(listedOf(pick.selected))
    return (candidate: HeldCandidate) => best.has(candidate)
  }
  const isBestKind = bestOf(scoped, choice)
  const choices = stretches.map(({ episodes, pool, choice: pick }): Stretch => ({
    episodes,
    target: pick.blocked ? undefined : listedOf(pick.selected),
    isBest: bestOf(pool, pick),
    dormant: pick.blocked && !releaseForbidden(pick.selected.release),
  }))
  const owned = ownership.settle(
    {
      candidates: candidatesOfPart,
      target: blocked ? undefined : target,
      isBest: isBestKind,
      ...(choices.length ? { stretches: choices } : {}),
    },
    { strict: preferences.strict, acceptAlternatives: preferences.accept_alternatives },
  )
  const dormant =
    !owned.settled &&
    (choices.length ? choices.every(stretch => stretch.dormant) : blocked && !releaseForbidden(target.release))
  const unsettled = owned.episodes?.unsettled.size ?? 0
  const evidence = owned.episodes
  const perEpisode =
    choices.length > 0 ||
    (unsettled > 0 && unsettled < episodes.length) ||
    (evidence &&
      candidatesOfPart.some(candidate => {
        const count = evidence.held(candidate).size
        return count > 0 && count < episodes.length
      }))
  const targets: readonly Stretch[] = choices.length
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
    const primary: HeldCandidate = sharedBatch
      ? (candidatesOfPart.find(candidate => same(candidate.release, sharedBatch)) ?? { release: sharedBatch })
      : target
    const others = primary === target ? alts : candidatesOfPart
    const options = distinctReleases(primary, others, ownership.sameListing).map(candidate => ({
      candidate,
      publicOnly,
      covered: ownership.covered(candidate),
      row: releaseDict(isBestKind(candidate) ? 'best' : 'alt', candidate, label, url, {
        // A private-tracker release is never a public-tracker mode target, even when it is all the library holds.
        // Nor is the release Prowlarr cannot reach, whose place another release took.
        target:
          !candidate.release.excluded_by &&
          targets.some(choice => choice.target && ownership.sameListing(candidate, choice.target)) &&
          (!publicOnly || isDownloadable(candidate.release)),
        ownership: owned.ownership(candidate),
        mismatchedSizes: owned.episodes?.mismatchedSizes(candidate),
      }),
    }))
    if (perEpisode) applyEpisodeTargets(options, targets, holdings, owned, ownership.sameListing)
    return options.map(({ row, candidate }) => {
      const cuts = episodeCuts(candidate.scope, row.selected_files)
      return cuts.length ? { ...row, cuts } : row
    })
  }
  return {
    picked: true,
    label,
    outcome: dormant ? 'outside_preferences' : 'listed',
    url,
    ...(entry.notes ? { notes: entry.notes } : {}),
    target: target.release,
    alternatives: alts.map(candidate => candidate.release),
    blocked,
    settled: owned.settled,
    heldGroups: owned.heldGroups,
    uncoveredEpisodes,
    rows,
  }
}

type CopyExclusion = Pick<ReleaseCandidate, 'excluded_by' | 'excluded_kind'>

export function replacesCopy(
  copy: CopyExclusion,
  listed: CopyExclusion,
  hasTorrent: { copy: boolean; listed: boolean },
): boolean {
  if (releaseForbidden(copy) !== releaseForbidden(listed)) return releaseForbidden(listed)
  if (Boolean(copy.excluded_by) !== Boolean(listed.excluded_by)) return Boolean(listed.excluded_by)
  return hasTorrent.copy && !hasTorrent.listed
}

const excluded = (candidate: ScopedCandidate, release: Partial<ReleaseCandidate>): ScopedCandidate => ({
  ...candidate,
  release: { ...candidate.release, ...release },
})

type PreferenceExclusion = (candidate: ScopedCandidate) => string | undefined

function preferenceExclusion(preferences: ReleasePreferences): PreferenceExclusion {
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
 * Alternatives compete only when accepted, or where dual audio is preferred and no eligible best release has it. After
 * any dual-audio preference, prefer a complete release, then a best flag, a public torrent and finally the preferred
 * size. `standIn` lets an alternative replace a target that cannot be fetched.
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

function distinctReleases(
  first: HeldCandidate,
  others: readonly HeldCandidate[],
  same: (left: HeldCandidate, right: HeldCandidate) => boolean,
): HeldCandidate[] {
  const listings: HeldCandidate[] = []
  for (const candidate of [first, ...others]) {
    const index = listings.findIndex(listing => same(listing, candidate))
    if (index < 0) listings.push(candidate)
    else if (
      replacesCopy(candidate.release, listings[index].release, {
        copy: isDownloadable(candidate.release),
        listed: isDownloadable(listings[index].release),
      })
    )
      listings[index] = candidate
  }
  return listings
}

function sourcesWithEpisodes<Source extends TorrentFiles | PrivateSource>(
  sources: Source[],
  { scope }: HeldCandidate,
): Source[] {
  const placed = [...(scope?.episode_files || []), ...(scope?.alternate_cuts || [])]
  if (sources.length < 2 || !placed.length) return sources
  const fileKey = ({ name, length }: ListedFile) => `${length}:${name}`
  const episodesByFile = new Map<string, number[]>()
  for (const { file, episodes } of placed)
    episodesByFile.set(fileKey(file), [...(episodesByFile.get(fileKey(file)) || []), ...episodes])
  return sources.map(source => {
    const own = source.files.flatMap(file => episodesByFile.get(fileKey(file)) || [])
    return own.length ? { ...source, episodes: [...new Set(own)].sort((left, right) => left - right) } : source
  })
}

function releaseDict(
  kind: 'best' | 'alt',
  candidate: HeldCandidate,
  part: string | null,
  url: string,
  flags: { target: boolean; ownership: Ownership; mismatchedSizes?: Record<string, number> },
): Release {
  const { release } = candidate
  const result: Release = {
    kind,
    releaseGroup: release.releaseGroup,
    tracker: release.tracker,
    quality: release.quality,
    tags: release.tags || [],
    dual_audio: Boolean(release.dual_audio),
    size: release.size || 0,
    listed_size: (release.listed_size ?? release.size) || 0,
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
  if (release.torrent_files?.length) result.torrent_files = sourcesWithEpisodes(release.torrent_files, candidate)
  if (!result.torrent_available && release.private_sources?.length)
    result.private_sources = sourcesWithEpisodes(release.private_sources, candidate)
  if (flags.target) result.target = true
  if (flags.ownership !== 'none') result.ownership = flags.ownership
  if (flags.mismatchedSizes) result.mismatched_sizes = flags.mismatchedSizes
  if (release.excluded_by) result.excluded_by = release.excluded_by
  if (release.excluded_by && release.excluded_kind) result.excluded_kind = release.excluded_kind
  if (release.excluded_by && release.episode_misfit) result.episode_misfit = { ...release.episode_misfit }
  return result
}
