import { normalizeInfoHash } from '../shared/ids.js'
import { normalizeTorrentPath, releaseForbidden, torrentHashes } from '../shared/download-plan.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { VIDEO_FILE, sameRelease, episodeFromFilename, episodeTitle, type ParsedEpisode } from '../shared/releases.js'
import type {
  ReleaseCandidate,
  Release,
  ReleasePreferences,
  ChainPart,
  ChainEntry,
  LocalSeason,
  SeaDexEntry,
  SeaDexSlot,
  ResolvedPart,
} from './types.js'
import type { EpisodeMisfit } from '../shared/contracts.js'

export function isDownloadable(release: Pick<ReleaseCandidate, 'info_hashes'>): boolean {
  return torrentHashes(release).length > 0
}

export { VIDEO_FILE, episodeFromFilename, type ParsedEpisode }
const sameText = (left: unknown, right: unknown) =>
  String(left || '')
    .trim()
    .toLowerCase() ===
  String(right || '')
    .trim()
    .toLowerCase()

/** Average size of one episode file, so a season batch and a single cour compare on the same scale. */
export function episodeBytes(candidate: ReleaseCandidate, episodeCount?: number | null): number {
  const parsed = (candidate.source_files || [])
    .map(file => ({ file, episode: episodeFromFilename(file.name) }))
    .filter(item => item.episode !== null)
  const numbered = parsed.some(item => item.episode!.explicit) ? parsed.filter(item => item.episode!.explicit) : parsed
  const episodes = new Set(numbered.map(item => `${item.episode!.season ?? ''}:${item.episode!.episode}`)).size
  if (episodes > 0) return numbered.reduce((total, item) => total + (item.file.length || 0), 0) / episodes
  return (
    (candidate.size || 0) /
    (episodeCount && episodeCount > 0 ? episodeCount : candidate.file_count > 0 ? candidate.file_count : 1)
  )
}

/** Why the saved preferences never target this candidate; undefined when they allow it. */
export function exclusionReason(
  candidate: ReleaseCandidate,
  episodeCount: number | null | undefined,
  preferences: ReleasePreferences,
): string | undefined {
  if (preferences.ignored_groups.some(group => sameText(group, candidate.releaseGroup))) return 'Ignored release group'
  if (preferences.ignored_trackers.some(tracker => sameText(tracker, candidate.tracker))) return 'Ignored tracker'
  if (preferences.max_episode_gb > 0 && episodeBytes(candidate, episodeCount) > preferences.max_episode_gb * 1024 ** 3)
    return `Over ${preferences.max_episode_gb} GB per episode`
  return undefined
}

/** Folders of bonus content; their files are never regular episodes, whatever numbers their names carry. */
const EXTRAS_FOLDER = /^(?:extras?|specials?|bonus(?:es)?|nc(?:op|ed)?s?|menus?)$/i

/**
 * The regular episodes a release numbers a season with, under the rules file scoping uses: explicitly labelled
 * episodes win over unlabelled numbers, a release numbered by season is read in the target season (else its most
 * frequent one), and `S00` specials, unnumbered OVA files, NC files and extras folders are set aside.
 * `inSeason` counts only the episodes labelled `SxxEyy` with the target season itself.
 */
export function regularEpisodes(release: ReleaseCandidate, season: number): { count: number; inSeason: number } {
  const files = release.source_files?.length
    ? release.source_files
    : release.torrent_files?.flatMap(torrent => torrent.files) || []
  const parsed = files
    .filter(
      file =>
        !file.name
          .split(/[\\/]/)
          .slice(0, -1)
          .some(folder => EXTRAS_FOLDER.test(folder.trim())),
    )
    .flatMap(file => {
      const episode = episodeFromFilename(file.name)
      return episode && Number.isInteger(episode.episode) ? [episode] : []
    })
  const numbered = parsed.some(episode => episode.explicit) ? parsed.filter(episode => episode.explicit) : parsed
  const frequency = new Map<number, number>()
  for (const episode of numbered)
    if (episode.season && episode.season > 0) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  const primary = frequency.has(season)
    ? season
    : ([...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null)
  const distinct = (pick: (episode: ParsedEpisode) => boolean) =>
    new Set(numbered.filter(pick).map(episode => episode.episode)).size
  return {
    count: distinct(episode => episode.season === primary),
    inSeason: distinct(episode => episode.season === season),
  }
}

/** Regular episodes a release may number beyond or short of the series and still fit: a special or a skipped recap. */
const FIT_ALLOWANCE = 2

/** What a release's numbering is measured against in one Sonarr season or part. */
export interface EpisodeFit {
  season: number
  /** Episodes the release's SeaDex entry covers in Sonarr, across every season and part it spans. */
  covered: number
  /** Episodes of the whole Sonarr season, or seasons, those episodes sit in. */
  seasonEpisodes: number
  /** AniList's episode count for the release's entry, summed across the parts that list the release. */
  anilistEpisodes: number
  /** The series' episode order, when Sonarr reports one. */
  episodeOrder?: string
}

/**
 * Whether a release's episode numbering cannot fit the series' episode order, judged on structure alone.
 * It fits within two episodes of what its entry covers or of the whole season. A longer release is flagged only
 * when it numbers the extra episodes in the target season itself; a shorter one only when it has exactly AniList's
 * count, which marks combined episodes rather than an incomplete batch. Returns the counts that disagree.
 */
export function episodeMisfit(release: ReleaseCandidate, fit: EpisodeFit): EpisodeMisfit | undefined {
  const { count, inSeason } = regularEpisodes(release, fit.season)
  const sizes = [fit.covered, fit.seasonEpisodes].filter(size => size > 0)
  if (!count || !sizes.length || sizes.some(size => Math.abs(count - size) <= FIT_ALLOWANCE)) return undefined
  const misfit = (episodes: number): EpisodeMisfit => ({
    release_episodes: episodes,
    series_episodes: fit.seasonEpisodes,
    ...(fit.episodeOrder ? { episode_order: fit.episodeOrder } : {}),
  })
  const most = Math.max(...sizes)
  if (count > most) return inSeason > most + FIT_ALLOWANCE ? misfit(inSeason) : undefined
  if (count < Math.min(...sizes) && count === fit.anilistEpisodes) return misfit(count)
  return undefined
}

/**
 * Chooses the download target among the releases SeaDex lists for one season or cour.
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
  if (episodeCount && episodeCount > 0) {
    const matching = pool.filter(candidate => candidate.file_count === episodeCount)
    if (matching.length) pool = matching
  }
  const downloadable = pool.filter(isDownloadable)
  const selectedPool = downloadable.length ? downloadable : pool
  // An unknown size never wins as the smallest release.
  const beats =
    preferences.size === 'smallest'
      ? (candidate: ReleaseCandidate, best: ReleaseCandidate) => (candidate.size || Infinity) < (best.size || Infinity)
      : (candidate: ReleaseCandidate, best: ReleaseCandidate) => (candidate.size || 0) > (best.size || 0)
  const chosen = selectedPool.reduce((best, candidate) => (beats(candidate, best) ? candidate : best))
  return [chosen, candidates.filter(candidate => candidate !== chosen)]
}

function extraBelongsToPart(name: string, partNumber: number): boolean {
  const padded = String(partNumber).padStart(2, '0')
  return new RegExp(`(?:P(?:art)?[ ._-]*0?${partNumber}\\b.*(?:NCOP|NCED)|(?:NCOP|NCED)[ ._-]*${padded}\\b)`, 'i').test(
    name,
  )
}

/** Continuous AniList entries need verified Sonarr-season or absolute coverage. */
export function scopeReleaseToSeasonRange(
  release: ReleaseCandidate,
  episodes: number[],
  offset: number,
  season: number,
): ReleaseCandidate | null {
  const expected = [...new Set(episodes)]
  if (!expected.length) return null
  const files = release.source_files?.length
    ? release.source_files
    : release.torrent_files?.flatMap(torrent => torrent.files) || []
  const parsedFiles = files.map(file => ({ file, episode: episodeFromFilename(file.name) }))
  const hasExplicit = parsedFiles.some(({ episode }) => episode?.explicit)
  const parsed = parsedFiles.filter(
    ({ episode }) => episode && Number.isInteger(episode.episode) && (!hasExplicit || episode.explicit),
  )
  const bySeason = parsed.filter(({ episode }) => episode!.season === season)
  const absolute = parsed.filter(({ episode }) => episode!.season === null)
  // Whole-series encodes sometimes put absolute numbers under S01E. Other
  // explicitly numbered seasons must never stand in for the requested season.
  const seriesSeason = parsed.filter(({ episode }) => episode!.season === 1)
  const ranges = [
    { files: bySeason, numbers: expected },
    { files: absolute, numbers: expected.map(number => number + offset) },
    { files: seriesSeason, numbers: expected.map(number => number + offset) },
  ]
  for (const range of ranges) {
    const available = new Set(range.files.map(({ episode }) => episode!.episode))
    if (!range.numbers.every(number => available.has(number))) continue
    const selected = new Set(range.numbers)
    const chosen = [
      ...new Map(
        range.files
          .filter(({ episode }) => selected.has(episode!.episode))
          .map(({ file }) => [normalizeTorrentPath(file.name), file]),
      ).values(),
    ]
    return {
      ...release,
      file_count: expected.length,
      size: chosen.reduce((sum, file) => sum + file.length, 0),
      selected_files: chosen.map(file => file.name),
    }
  }
  return null
}

/**
 * The words of a title, so "To LOVE-Ru: Darkness" and "To LOVE-Ru Darkness" compare as the same title. An ordinal
 * reads as its number, as AniList's "Darkness 2" names the series a release calls "Darkness 2nd".
 */
function titleWords(title: string): Set<string> {
  return new Set(
    title
      .normalize('NFKD')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .map(word => word.replace(/^(\d+)(?:st|nd|rd|th)$/, '$1')),
  )
}

/** How alike two titles are: the share of all their words that both have. */
function titleLikeness(left: Set<string>, right: Set<string>): number {
  const shared = [...left].filter(word => right.has(word)).length
  return shared / (left.size + right.size - shared || 1)
}

/**
 * A multi-series release numbers each series from 1, so one episode number names files of several series:
 * "To LOVE-Ru 03" and "To LOVE-Ru Darkness 03". When an episode number repeats under different series titles, keeps
 * the files of the series whose title is most like one of the entry's titles. Keeps every file when no number
 * repeats, or when no series title stands out.
 */
function entrySeriesFiles<T extends { file: { name: string }; parsed: ParsedEpisode | null }>(
  files: T[],
  titles: string[],
): T[] {
  const seriesOf = new Map(files.map(item => [item, [...titleWords(episodeTitle(item.file.name) || '')].join(' ')]))
  const seriesByEpisode = new Map<number, Set<string>>()
  for (const [item, series] of seriesOf) {
    const episode = item.parsed!.episode
    seriesByEpisode.set(episode, (seriesByEpisode.get(episode) || new Set()).add(series))
  }
  if (![...seriesByEpisode.values()].some(series => series.size > 1)) return files
  const wanted = titles.map(titleWords).filter(words => words.size)
  const ranked = [...new Set(seriesOf.values())]
    .map(series => ({
      series,
      likeness: Math.max(0, ...wanted.map(words => titleLikeness(titleWords(series), words))),
    }))
    .sort((left, right) => right.likeness - left.likeness)
  if (!ranked[0].likeness || ranked[0].likeness === ranked[1]?.likeness) return files
  return files.filter(item => seriesOf.get(item) === ranked[0].series)
}

/**
 * Restrict downloads to regular episodes. For split cours this also scopes a
 * whole-season torrent to the current cour; for normal seasons it removes
 * specials, extras, and other files when the full episode set is identifiable. In a multi-series release, only
 * the series named like one of `titles` (the entry's and the season's) is selected.
 */
export function scopeReleaseToPart(
  release: ReleaseCandidate,
  episodeCount: number | null | undefined,
  partIndex: number,
  partCount: number,
  episodeOffset?: number,
  targetSeason?: number,
  titles: string[] = [],
): ReleaseCandidate {
  const files = release.source_files || []
  if (!episodeCount || episodeCount <= 0 || !files.length) return release

  const parsedFiles = files.map(file => ({ file, parsed: episodeFromFilename(file.name) }))
  const hasExplicitEpisodes = parsedFiles.some(({ parsed }) => parsed?.explicit)
  const parsed = hasExplicitEpisodes
    ? parsedFiles.map(item => (item.parsed?.explicit ? item : { ...item, parsed: null }))
    : parsedFiles
  const seasonFrequency = new Map<number, number>()
  for (const item of parsed) {
    const season = item.parsed?.season
    if (season && season > 0 && Number.isInteger(item.parsed?.episode))
      seasonFrequency.set(season, (seasonFrequency.get(season) || 0) + 1)
  }
  // A positive SxxE season wins when present; otherwise the torrent uses absolute
  // numbering (season null) and we scope on those files, ignoring S00 specials.
  const primarySeason =
    targetSeason !== undefined && seasonFrequency.has(targetSeason)
      ? targetSeason
      : ([...seasonFrequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null)
  const inScope = (season: number | null): boolean =>
    primarySeason !== null ? season === primarySeason : season === null
  const episodeFiles = entrySeriesFiles(
    parsed.filter(item => item.parsed && Number.isInteger(item.parsed.episode) && inScope(item.parsed.season)),
    titles,
  )
  const episodeNumbers = [...new Set(episodeFiles.map(item => item.parsed!.episode))].sort(
    (left, right) => left - right,
  )
  const splitSeason = partCount > 1
  if (episodeNumbers.length < episodeCount) return release

  // A part-sized upload is already scoped to its cour, even when its episode
  // numbering starts at one. Only apply the offset to larger season batches.
  const start =
    (splitSeason || (episodeOffset ?? 0) > 0) && episodeNumbers.length > episodeCount
      ? (episodeOffset ?? partIndex * episodeCount)
      : 0
  const selectedNumbers = episodeNumbers.slice(start, start + episodeCount)
  if (selectedNumbers.length < episodeCount) return release
  const selected = new Set(selectedNumbers)
  const partNumber = partIndex + 1
  const selectedEpisodeFiles = episodeFiles.filter(({ parsed: episode }) => selected.has(episode!.episode))
  const selectedEpisodeFileSet = new Set(selectedEpisodeFiles.map(({ file }) => file))
  // The catalog may already have narrowed source_files to one season/cour while
  // the underlying torrent still contains other seasons or extras.
  const selectedPaths = new Set(selectedEpisodeFiles.map(({ file }) => normalizeTorrentPath(file.name)))
  const hasOtherTorrentFiles = release.torrent_files?.some(catalog =>
    catalog.files.some(file => !selectedPaths.has(normalizeTorrentPath(file.name))),
  )
  if (selectedEpisodeFiles.length === files.length && !hasOtherTorrentFiles) return release
  if (!splitSeason) {
    return {
      ...release,
      size: selectedEpisodeFiles.reduce((total, { file }) => total + file.length, 0),
      file_count: selectedNumbers.length,
      selected_files: selectedEpisodeFiles.map(({ file }) => file.name),
    }
  }
  const scopedFiles = parsed.filter(
    ({ file, parsed: episode }) =>
      selectedEpisodeFileSet.has(file) || (!episode && extraBelongsToPart(file.name, partNumber)),
  )
  if (!scopedFiles.length) return release

  return {
    ...release,
    size: scopedFiles.reduce((total, { file }) => total + file.length, 0),
    file_count: selectedNumbers.length,
    selected_files: selectedEpisodeFiles.map(({ file }) => file.name),
  }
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
    info_hashes: [...(release.info_hashes || [])],
    torrent_available: isDownloadable(release),
  }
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

export function seadexSlot(entry: SeaDexEntry, season: number): SeaDexSlot | null {
  const direct = entry.seasons?.[season]
  if (direct?.candidates?.length) return direct
  const buckets = Object.entries(entry.seasons || {}).filter(([, value]) => value.candidates?.length)
  // A single bucket may use release numbering rather than Sonarr numbering.
  // Multiple buckets explicitly distinguish seasons; guessing the nearest one
  // would offer another season's files for an uncovered mapped season.
  return buckets.length === 1 ? buckets[0][1] : null
}

export function entryParts(entry: ChainEntry): ChainPart[] {
  return entry.parts || [{ id: entry.id, episodeCount: entry.episodeCount ?? null }]
}

/**
 * AniList tells us which entries form a split season, while Sonarr's episode
 * list is sourced from TVDB and is authoritative for the episodes in it.
 */
export function effectiveSeasonParts(local: Pick<LocalSeason, 'episode_numbers'>, parts: ChainPart[]): ChainPart[] {
  const episodeNumbers = [
    ...new Set<number>(
      (local.episode_numbers || []).map(Number).filter((episode: number) => Number.isInteger(episode) && episode > 0),
    ),
  ].sort((left, right) => left - right)
  if (!episodeNumbers.length || !parts.length) return parts

  if (parts.length === 1) {
    return [{ ...parts[0], episodeCount: episodeNumbers.length, episodeNumbers }]
  }

  // Earlier AniList counts define the cour boundaries. The final cour gets
  // every TVDB episode that remains, correcting stale AniList season totals.
  let offset = 0
  return parts.map((part, index) => {
    const isLast = index === parts.length - 1
    const boundaryCount = Math.max(0, Number(part.episodeCount || 0))
    const partEpisodes = isLast ? episodeNumbers.slice(offset) : episodeNumbers.slice(offset, offset + boundaryCount)
    offset += partEpisodes.length
    return { ...part, episodeCount: partEpisodes.length, episodeNumbers: partEpisodes }
  })
}

/**
 * The distinct releases of one season or cour, the chosen one first. Copies of one release on
 * several trackers collapse into the downloadable copy; a group's other releases stay listed.
 */
export function orderedPartReleases(
  best: ReleaseCandidate,
  alternatives: ReleaseCandidate[],
): Array<['best' | 'alt', ReleaseCandidate]> {
  const listings: ReleaseCandidate[] = []
  for (const release of [best, ...alternatives]) {
    const index = listings.findIndex(listing => sameRelease(listing, release, true))
    if (index < 0) listings.push(release)
    else if (isDownloadable(release) && !isDownloadable(listings[index])) listings[index] = release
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

export function partBestGroups(part: Pick<ResolvedPart, 'best' | 'alts'>): Set<string> {
  return new Set(
    orderedPartReleases(part.best, part.alts)
      .filter(([kind]) => kind === 'best')
      .map(([, release]) => release.releaseGroup.trim().toLowerCase()),
  )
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
