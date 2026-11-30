import { normalizeInfoHash } from '../shared/ids.js'
import { releaseForbidden, torrentHashes } from '../shared/download-plan.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { VIDEO_FILE, sameRelease } from '../shared/releases.js'
import { episodeBytes, scopeHashes } from './season-scope.js'
import type { ReleaseCandidate, Release, ReleasePreferences, ResolvedPart } from './types.js'

export function isDownloadable(release: Pick<ReleaseCandidate, 'info_hashes'>): boolean {
  return torrentHashes(release).length > 0
}

export { VIDEO_FILE }
const sameText = (left: unknown, right: unknown) =>
  String(left || '')
    .trim()
    .toLowerCase() ===
  String(right || '')
    .trim()
    .toLowerCase()

/**
 * Why the saved preferences never target this candidate; undefined when they allow it. A candidate listed for a
 * season carries the size of one of its episodes; any other is read without a season.
 */
export function exclusionReason(
  candidate: ReleaseCandidate,
  episodeCount: number | null | undefined,
  preferences: ReleasePreferences,
): string | undefined {
  if (preferences.ignored_groups.some(group => sameText(group, candidate.releaseGroup))) return 'Ignored release group'
  if (preferences.ignored_trackers.some(tracker => sameText(tracker, candidate.tracker))) return 'Ignored tracker'
  if (
    preferences.max_episode_gb > 0 &&
    (candidate.episode_bytes ?? episodeBytes(candidate, episodeCount)) > preferences.max_episode_gb * 1024 ** 3
  )
    return `Over ${preferences.max_episode_gb} GB per episode`
  return undefined
}

/**
 * Whether a candidate holds every episode of its part: one carrying a season scope that looked its episodes up when
 * no episode of the part is missing, any other when the file count the pick compares is the part's `episodeCount`.
 */
function holdsEveryEpisode(candidate: ReleaseCandidate, episodeCount: number | null | undefined): boolean {
  const missing = candidate.season_scope?.missing_episodes
  if (missing) return !missing.length
  const files = picked(candidate).file_count
  return Boolean(episodeCount && episodeCount > 0) && files === episodeCount
}

/**
 * The size and file count the pick compares: those of the files the candidate's season scope takes, else of its
 * labelled season, else of the listed release.
 */
const picked = (candidate: ReleaseCandidate): Pick<ReleaseCandidate, 'size' | 'file_count'> =>
  candidate.season_scope ?? candidate.labelled_season ?? candidate
const pickedSize = (candidate: ReleaseCandidate) => picked(candidate).size

/**
 * Chooses the download target among the releases one part lists of its SeaDex entry's release list, compared on what
 * the part takes of them: a release holding every episode of the part before one lacking some, then a torrent over
 * none, then the size of the part's files. A Radarr movie's or a season 0's release, which has no season scope, is
 * compared on its labelled season: by its file count against `episodeCount` and at its size.
 * With the default preferences this is the largest best release whose numbering fits the series.
 * Returns no target, but every candidate, when the preferences or the episode order exclude them all.
 * `seadexPick` asks for SeaDex's own pick instead, which looks at no exclusion at all.
 */
export function pickBest(
  candidates: ReleaseCandidate[],
  episodeCount?: number | null,
  preferences: ReleasePreferences = DEFAULT_RELEASE_PREFERENCES,
  { seadexPick = false }: { seadexPick?: boolean } = {},
): [ReleaseCandidate | null, ReleaseCandidate[]] {
  if (!candidates.length) return [null, []]
  // Excluded releases still decide whether SeaDex flags any release as best, so an alternative never stands in
  // for an excluded best release unless alternatives are accepted.
  const anyFlagged = candidates.some(candidate => candidate.is_best)
  const countsAsBest = (candidate: ReleaseCandidate) => candidate.is_best || !anyFlagged
  let pool = candidates.filter(
    candidate =>
      (seadexPick || (!releaseForbidden(candidate) && !exclusionReason(candidate, episodeCount, preferences))) &&
      (countsAsBest(candidate) || preferences.accept_alternatives),
  )
  if (!pool.length) return [null, [...candidates]]
  if (preferences.dual_audio && pool.some(candidate => candidate.dual_audio))
    pool = pool.filter(candidate => candidate.dual_audio)
  if (pool.some(countsAsBest)) pool = pool.filter(countsAsBest)
  const complete = pool.filter(candidate => holdsEveryEpisode(candidate, episodeCount))
  if (complete.length) pool = complete
  const downloadable = pool.filter(isDownloadable)
  const selectedPool = downloadable.length ? downloadable : pool
  // An unknown size never wins as the smallest release.
  const beats =
    preferences.size === 'smallest'
      ? (candidate: ReleaseCandidate, best: ReleaseCandidate) =>
          (pickedSize(candidate) || Infinity) < (pickedSize(best) || Infinity)
      : (candidate: ReleaseCandidate, best: ReleaseCandidate) => (pickedSize(candidate) || 0) > (pickedSize(best) || 0)
  const chosen = selectedPool.reduce((best, candidate) => (beats(candidate, best) ? candidate : best))
  return [chosen, candidates.filter(candidate => candidate !== chosen)]
}

export function releaseDict(
  kind: 'best' | 'alt',
  release: ReleaseCandidate,
  part?: string | null,
  url?: string,
  flags: { target?: boolean; satisfies?: boolean; files_match?: boolean } = {},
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
  if (flags.satisfies !== undefined) result.satisfies = flags.satisfies
  if (flags.files_match) result.files_match = true
  if (release.excluded_by) result.excluded_by = release.excluded_by
  if (release.excluded_by && release.excluded_kind) result.excluded_kind = release.excluded_kind
  if (release.excluded_by && release.episode_misfit) result.episode_misfit = { ...release.episode_misfit }
  return result
}

/**
 * Whether `copy` is listed in place of `listed`, another copy of the same release: a copy that fits the series'
 * episode order before one that does not, as a torrent holding more than the season can number it another way, and
 * then a copy with a torrent before one without.
 */
export function replacesCopy(
  copy: { excluded_kind?: ReleaseCandidate['excluded_kind'] },
  listed: { excluded_kind?: ReleaseCandidate['excluded_kind'] },
  hasTorrent: { copy: boolean; listed: boolean },
): boolean {
  if (releaseForbidden(copy) !== releaseForbidden(listed)) return releaseForbidden(listed)
  return hasTorrent.copy && !hasTorrent.listed
}

/**
 * The distinct releases of one season or part, the chosen one first. Copies of one release on
 * several trackers collapse into the downloadable copy, unless that one does not fit the series' episode order;
 * a group's other releases stay listed.
 */
export function orderedPartReleases(
  best: ReleaseCandidate,
  alternatives: ReleaseCandidate[],
): Array<['best' | 'alt', ReleaseCandidate]> {
  const listings: ReleaseCandidate[] = []
  for (const release of [best, ...alternatives]) {
    const index = listings.findIndex(listing => sameRelease(listing, release, true))
    if (index < 0) listings.push(release)
    else if (
      replacesCopy(release, listings[index], {
        copy: isDownloadable(release),
        listed: isDownloadable(listings[index]),
      })
    )
      listings[index] = release
  }
  return listings.map((release, index) => [index === 0 || release.is_best ? 'best' : 'alt', release])
}

export function commonBestRelease(
  resolved: Pick<ResolvedPart, 'best' | 'alts'>[],
  localGroups: Set<string>,
): ReleaseCandidate | null {
  if (resolved.length < 2) return null
  let common: Set<string> | null = null
  const releases = new Map<string, ReleaseCandidate>()
  for (const part of resolved) {
    const keys = new Set<string>()
    for (const release of [part.best, ...part.alts] as ReleaseCandidate[]) {
      if (!release.is_best || !isDownloadable(release) || !localGroups.has(release.releaseGroup.trim().toLowerCase()))
        continue
      const hashes = release.info_hashes.flatMap(hash => normalizeInfoHash(hash) ?? []).sort()
      if (!hashes.length) continue
      const key = `${release.releaseGroup.trim().toLowerCase()}\0${hashes.join('\0')}`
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
