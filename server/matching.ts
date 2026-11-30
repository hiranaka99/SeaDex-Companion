import { normalizeInfoHash } from '../shared/ids.js'
import { releaseForbidden, torrentHashes } from '../shared/download-plan.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { VIDEO_FILE, sameRelease } from '../shared/releases.js'
import { episodeBytes, scopeHashes } from './season-scope.js'
import { regularEpisodes, type EpisodeRef } from './episode-map.js'
import type {
  ReleaseCandidate,
  Release,
  ReleasePreferences,
  ChainPart,
  ChainEntry,
  LocalSeason,
  ResolvedPart,
  SonarrEpisode,
} from './types.js'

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

export function entryParts(entry: ChainEntry): ChainPart[] {
  return entry.parts || [{ id: entry.id, episodeCount: entry.episodeCount ?? null }]
}

/**
 * The leading episodes (see `GLOSSARY.md`) of a Sonarr season, as the specials Sonarr files them as, in Sonarr's
 * absolute order: AniList counts `anilistEpisodes` for the season, k more than the season's regular episodes, and
 * Sonarr's absolute numbering puts k specials directly before the season's first episode. None when either does not
 * hold. A special without an absolute number is never a leading episode, and the library reader gives a special none
 * when the series' regular episodes do not carry Sonarr's own absolute numbers (`seriesEpisodes`).
 */
export function leadingSpecials(episodes: SonarrEpisode[], season: number, anilistEpisodes: number): EpisodeRef[] {
  const own = regularEpisodes(episodes).filter(episode => episode.season === season)
  const leading = anilistEpisodes - own.length
  const start = own[0]?.absolute
  if (!own.length || leading <= 0 || !start) return []
  const byAbsolute = new Map(
    episodes.flatMap(episode => (episode.season === 0 && episode.absolute ? [[episode.absolute, episode]] : [])),
  )
  const before = Array.from({ length: leading }, (_, index) => byAbsolute.get(start - leading + index))
  return before.every(special => special !== undefined)
    ? before.map(special => ({ season: special.season, episode: special.episode }))
    : []
}

/**
 * AniList tells us which entries form a split season, while Sonarr's episode
 * list is sourced from TVDB and is authoritative for the episodes in it.
 *
 * AniList can count episodes at the season's start that Sonarr files as specials, its leading episodes. The
 * season has `leadingEpisodes` of them (`leadingSpecials`), up to the episodes Sonarr's season is short of AniList's count.
 * They are noted on the first part, which is that many shorter in Sonarr's numbering; without them, the episodes
 * Sonarr's season is short fall on the last part.
 */
export function effectiveSeasonParts(
  local: Pick<LocalSeason, 'episode_numbers'>,
  parts: ChainPart[],
  leadingEpisodes = 0,
): ChainPart[] {
  const episodeNumbers = [
    ...new Set<number>(
      (local.episode_numbers || []).map(Number).filter((episode: number) => Number.isInteger(episode) && episode > 0),
    ),
  ].sort((left, right) => left - right)
  if (!episodeNumbers.length || !parts.length) return parts
  const anilistEpisodes = parts.reduce((sum, part) => sum + Math.max(0, Number(part.episodeCount || 0)), 0)
  const leadingCount = Math.max(0, Math.min(leadingEpisodes, anilistEpisodes - episodeNumbers.length))
  const leadingNote = leadingCount ? { leadingEpisodes: leadingCount } : {}

  if (parts.length === 1) {
    return [{ ...parts[0], episodeCount: episodeNumbers.length, episodeNumbers, ...leadingNote }]
  }

  // Earlier AniList counts define the cour boundaries, the first without its leading episodes. The final cour gets
  // every TVDB episode that remains, correcting stale AniList season totals.
  let offset = 0
  return parts.map((part, index) => {
    const isLast = index === parts.length - 1
    const boundaryCount = Math.max(0, Number(part.episodeCount || 0) - (index === 0 ? leadingCount : 0))
    const partEpisodes = isLast ? episodeNumbers.slice(offset) : episodeNumbers.slice(offset, offset + boundaryCount)
    offset += partEpisodes.length
    return {
      ...part,
      episodeCount: partEpisodes.length,
      episodeNumbers: partEpisodes,
      ...(index === 0 ? leadingNote : {}),
    }
  })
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

export interface PartOwnership {
  have: Record<string, string[]>
  owned: Record<string, string[]>
  sizes: Record<string, number>
  precise: boolean
}

export function localPartOwnership(
  local: Omit<LocalSeason, 'size'> & { size?: number },
  parts: Pick<ChainPart, 'episodeCount' | 'episodeNumbers'>[],
): PartOwnership {
  const groups: string[] = [...(local.groups || [])]
  const episodeEntries = Object.entries(local.groups_by_episode || {})
    .map(
      ([group, episodes]) =>
        [group, new Set((episodes as unknown[]).map(Number).filter(episode => episode > 0))] as const,
    )
    .filter(([, episodes]) => episodes.size > 0)
  const precise = episodeEntries.length > 0
  const have: Record<string, string[]> = {}
  const owned: Record<string, string[]> = {}
  const sizes: Record<string, number> = {}
  const episodeSizes = new Map(
    Object.entries(local.sizes_by_episode || {}).map(([episode, size]) => [Number(episode), Number(size || 0)]),
  )
  const hasEpisodeSizes = episodeSizes.size > 0
  let offset = 0

  for (const [index, part] of parts.entries()) {
    const label = parts.length > 1 ? `Cour ${index + 1}` : ''
    const count = Number(part.episodeCount || 0)
    const explicitEpisodes = Array.isArray(part.episodeNumbers)
      ? part.episodeNumbers.map(Number).filter((episode: number) => Number.isInteger(episode) && episode > 0)
      : null
    const expected = explicitEpisodes || Array.from({ length: count }, (_, episodeIndex) => offset + episodeIndex + 1)
    if (!precise) {
      have[label] = [...groups].sort()
      owned[label] = [...groups].sort()
      sizes[label] = parts.length > 1 ? 0 : Number(local.size || 0)
      offset += count
      continue
    }
    have[label] = episodeEntries
      .filter(([, episodes]) => expected.some(episode => episodes.has(episode)))
      .map(([group]) => group)
      .sort()
    owned[label] = episodeEntries
      .filter(([, episodes]) => expected.length > 0 && expected.every(episode => episodes.has(episode)))
      .map(([group]) => group)
      .sort()
    sizes[label] = expected.reduce((total, episode) => total + (episodeSizes.get(episode) || 0), 0)
    offset += count
  }
  const totalExpectedEpisodes = parts.reduce((total, part) => total + Number(part.episodeCount || 0), 0)
  const localSize = Number(local.size || 0)
  // The proportional estimate is only a stand-in for when per-episode file
  // sizes are unavailable. When episode sizes exist, a part summing to zero
  // means it is genuinely unowned, so leave it at zero.
  if (parts.length > 1 && localSize > 0 && totalExpectedEpisodes > 0 && !hasEpisodeSizes) {
    for (const [index, part] of parts.entries()) {
      const label = `Cour ${index + 1}`
      if (!sizes[label]) sizes[label] = (localSize * Number(part.episodeCount || 0)) / totalExpectedEpisodes
    }
  }
  return { have, owned, sizes, precise }
}
