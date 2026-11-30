// The season scope: which files of a listed release one season, part or split season takes, read under one set of
// rules for the catalog, the assessment and saved results alike. See the glossary's "Season scope".

import { normalizeTorrentPath, planTorrents } from '../shared/download-plan.js'
import { CREDITLESS, VIDEO_FILE, episodeFromFilename, episodeTitle, type ParsedEpisode } from '../shared/releases.js'
import type { EpisodeMisfit } from '../shared/contracts.js'
import type { ReleaseCandidate } from './types.js'

type ListedFile = { name: string; length: number }
interface EpisodeFile {
  file: ListedFile
  episode: ParsedEpisode
}

/** Folders of bonus content; their files are never regular episodes, whatever numbers their names carry. */
const EXTRAS_FOLDER = /^(?:extras?|specials?|bonus(?:es)?|nc(?:op|ed)?s?|menus?)$/i

const inExtrasFolder = (name: string): boolean =>
  name
    .split(/[\\/]/)
    .slice(0, -1)
    .some(folder => EXTRAS_FOLDER.test(folder.trim()))

/** Whether a release holds a video file whose episode cannot be read, which may be any episode of the season. */
const holdsUnreadEpisodes = (files: ListedFile[]): boolean =>
  files.some(
    file =>
      VIDEO_FILE.test(file.name) &&
      !CREDITLESS.test(file.name) &&
      !inExtrasFolder(file.name) &&
      !episodeFromFilename(file.name),
  )

/** The season a file's own `SxxEyy` label names; null for a file with none. */
function fileSeason(name: string): number | null {
  const episode = episodeFromFilename(name)
  return episode?.explicit ? episode.season : null
}

/** The seasons a torrent's files label as `SxxEyy`, which are the seasons SeaDex lists it under. */
export function numberedSeasons(files: ListedFile[]): Set<number> {
  return new Set(files.flatMap(file => fileSeason(file.name) ?? []))
}

/**
 * The files one torrent holds for a season it is listed under: those labelled with that season when the torrent
 * labels several, else all of them. Size and count are those of the season's labelled files, or of the unlabelled
 * ones when none carries the season's label: a special labelled `S00Exx` is no file of a regular season.
 */
export function seasonFiles(
  files: ListedFile[],
  season: number,
  numbered: Set<number> = numberedSeasons(files),
): { files: ListedFile[]; size: number; count: number } {
  // A file without a label counts with season 0, as SeaDex's unlabelled torrents are listed there.
  const labelled = (target: number) => files.filter(file => (fileSeason(file.name) ?? 0) === target)
  const own = labelled(season)
  const counted = own.length || season === 0 ? own : files.filter(file => fileSeason(file.name) === null)
  return {
    files: numbered.size > 1 ? own : files,
    size: counted.reduce((sum, file) => sum + (file.length || 0), 0),
    count: counted.length,
  }
}

/** Every file a release lists for its season, or every file of its torrents when SeaDex's listing has none. */
const listedFiles = (release: ReleaseCandidate): ListedFile[] =>
  release.source_files?.length ? release.source_files : release.torrent_files?.flatMap(torrent => torrent.files) || []

/** The files a release lists beside every file of its torrents, as the catalog may list only one season's files. */
const everyFile = (release: ReleaseCandidate): ListedFile[] => [
  ...listedFiles(release),
  ...(release.torrent_files || []).flatMap(torrent => torrent.files),
]

/**
 * The regular episode files of a release: files in extras folders, creditless openings and endings, and files with
 * no whole episode number are set aside, and explicitly labelled episodes win over unlabelled numbers.
 */
function numberedEpisodes(files: ListedFile[]): EpisodeFile[] {
  const parsed = files.flatMap(file => {
    if (inExtrasFolder(file.name)) return []
    const episode = episodeFromFilename(file.name)
    return episode && Number.isInteger(episode.episode) ? [{ file, episode }] : []
  })
  // An `S00` special says nothing about how the regular episodes are numbered.
  return parsed.some(item => item.episode.explicit && item.episode.season !== 0)
    ? parsed.filter(item => item.episode.explicit)
    : parsed
}

/**
 * Whether a torrent numbers regular episodes without a season label. A batch can do so and still label a special
 * `S00Exx`, which then says nothing about the season its regular episodes belong to.
 */
export function hasUnlabelledEpisodes(files: ListedFile[]): boolean {
  return numberedEpisodes(files).some(item => !item.episode.explicit)
}

/** Episode numbers of a release's regular episodes, which tell complementary uploads from overlapping ones. */
export function listedEpisodes(release: ReleaseCandidate): number[] {
  return [...new Set(numberedEpisodes(listedFiles(release)).map(item => item.episode.episode))].sort(
    (left, right) => left - right,
  )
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
 * the files of the series whose title is most like one of `titles`. Keeps every file when no number repeats, or
 * when no series title stands out.
 */
function seriesFiles(files: EpisodeFile[], titles: string[]): EpisodeFile[] {
  const seriesOf = new Map(files.map(item => [item, [...titleWords(episodeTitle(item.file.name) || '')].join(' ')]))
  const seriesByEpisode = new Map<number, Set<string>>()
  for (const [item, series] of seriesOf)
    seriesByEpisode.set(item.episode.episode, (seriesByEpisode.get(item.episode.episode) || new Set()).add(series))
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
 * The regular episodes a release numbers a season with: a release labelled by season is read in the target season,
 * else in its most frequent one, and a release numbered absolutely is read whole. `S00` specials never count. Of a
 * multi-series release, only the series named like one of `titles` counts.
 */
function seasonEpisodes(release: ReleaseCandidate, season: number, titles: string[]): EpisodeFile[] {
  const numbered = numberedEpisodes(listedFiles(release))
  const frequency = new Map<number, number>()
  for (const { episode } of numbered)
    if (episode.season && episode.season > 0) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  const primary = frequency.has(season)
    ? season
    : ([...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null)
  return seriesFiles(
    numbered.filter(({ episode }) => episode.season === primary),
    titles,
  )
}

const distinctEpisodes = (files: EpisodeFile[]): number => new Set(files.map(item => item.episode.episode)).size

/** What a release's numbering is measured against in one Sonarr season or part. */
export interface EpisodeFit {
  /** Episodes the release's SeaDex entry covers in Sonarr, across every season and part it spans. */
  covered: number
  /** Episodes of the whole Sonarr season, or seasons, those episodes sit in. */
  seasonEpisodes: number
  /** AniList's episode count for the release's entry, summed across the parts that list the release. */
  anilistEpisodes: number
  /**
   * AniList's episode count of the title's other seasons that list the release too. A release that numbers its
   * episodes in one run may number theirs with this season's.
   */
  otherSeasons?: number
  /** The series' episode order, when Sonarr reports one. */
  episodeOrder?: string
}

/** Regular episodes a release may number beyond or short of the series and still fit: a special or a skipped recap. */
const FIT_ALLOWANCE = 2

/**
 * Whether a release numbers its regular episodes in one run: all under one season label, or under none. Such a
 * release can hold several of a title's seasons ("01"–"24", or `S01E01`–`S01E24`, for two seasons of 12), which one
 * that labels each season does not.
 */
function numbersOneRun(release: ReleaseCandidate): boolean {
  const files = [...everyFile(release), ...(release.private_sources || []).flatMap(source => source.files)]
  const seasons = numberedEpisodes(files)
    .map(({ episode }) => episode.season)
    // An `S00` special says nothing about how the regular episodes are numbered.
    .filter(season => season !== 0)
  return new Set(seasons).size <= 1
}

/**
 * Whether a release's episode numbering cannot fit the series' episode order, judged on structure alone and on the
 * release as listed, never on the episodes one part takes of it. It fits within two episodes of what its entry covers
 * or of the whole season, or of either with the title's other seasons that list it too when it numbers its episodes
 * in one run. A longer release is flagged only when it numbers the extra episodes in the target season itself; a
 * shorter one only when it has exactly AniList's count, which marks combined episodes rather than an incomplete
 * batch. Returns the counts that disagree.
 */
function episodeMisfit(
  release: ReleaseCandidate,
  season: number,
  titles: string[],
  fit: EpisodeFit,
): EpisodeMisfit | undefined {
  const episodes = seasonEpisodes(release, season, titles)
  const count = distinctEpisodes(episodes)
  const sizes = [fit.covered, fit.seasonEpisodes].filter(size => size > 0)
  const others = fit.otherSeasons && numbersOneRun(release) ? fit.otherSeasons : 0
  const spans = others ? sizes.map(size => size + others) : []
  if (!count || !sizes.length || [...sizes, ...spans].some(size => Math.abs(count - size) <= FIT_ALLOWANCE))
    return undefined
  const misfit = (counted: number): EpisodeMisfit => ({
    release_episodes: counted,
    series_episodes: fit.seasonEpisodes,
    ...(fit.episodeOrder ? { episode_order: fit.episodeOrder } : {}),
  })
  const most = Math.max(...sizes)
  if (count > most) {
    // Episodes labelled with the target season itself, which only a release labelled by season has.
    const inSeason = episodes[0]?.episode.season === season ? count : 0
    return inSeason > most + FIT_ALLOWANCE ? misfit(inSeason) : undefined
  }
  if (count < Math.min(...sizes) && count === fit.anilistEpisodes) return misfit(count)
  return undefined
}

/**
 * Average size of one regular episode file of a season, so a season batch and a single cour compare on the same
 * scale; without numbered episodes, the release's size over its episode or file count.
 */
export function episodeBytes(
  release: ReleaseCandidate,
  episodeCount?: number | null,
  season?: number,
  titles: string[] = [],
): number {
  const episodes = seasonEpisodes(release, season ?? 0, titles)
  const count = distinctEpisodes(episodes)
  if (count > 0) return episodes.reduce((total, item) => total + (item.file.length || 0), 0) / count
  return (
    (release.size || 0) /
    (episodeCount && episodeCount > 0 ? episodeCount : release.file_count > 0 ? release.file_count : 1)
  )
}

/**
 * What a part takes of a season SeaDex lists in `parts` parts of `total` episodes together: `episodes` of them. Both
 * counts, like the shape's offset, include the season's `leading` episodes (see the glossary's "Leading episode"),
 * which are the first part's. The total of a season with leading episodes is AniList's count, which a release that
 * numbers them all reaches.
 */
export interface PartTake {
  parts: number
  episodes: number | null
  total: number
  leading: number
}

/** One season, part or split season, as its season scope is taken of a listed release. */
export interface SeasonShape {
  /** The Sonarr season. */
  season: number
  /**
   * Episodes ahead of this part or split season in the absolute numbering a whole-series release uses, the season's
   * leading episodes among them.
   */
  offset: number
  /** Titles of the season's own series, which pick its files from a multi-series release. */
  titles: string[]
  /**
   * What the season takes: a part's episodes (a season SeaDex does not split is its only part), or a split season's
   * own Sonarr episode numbers.
   */
  take: PartTake | { split: number[] }
}

const withFiles = (release: ReleaseCandidate, files: ListedFile[], episodes: number): ReleaseCandidate => ({
  ...release,
  file_count: episodes,
  size: files.reduce((sum, file) => sum + file.length, 0),
  selected_files: files.map(file => file.name),
})

const uniqueFiles = (files: EpisodeFile[]): ListedFile[] => [
  ...new Map(files.map(({ file }) => [normalizeTorrentPath(file.name), file])).values(),
]

/**
 * A split season's own episodes: those labelled with the season, else its range of an absolutely numbered release,
 * which some whole-series encodes label `S01E`. Another explicitly labelled season never stands in for it. Null when
 * the release lacks any of the season's episodes.
 */
function splitScope(release: ReleaseCandidate, shape: SeasonShape, episodes: number[]): ReleaseCandidate | null {
  const expected = [...new Set(episodes)]
  if (!expected.length) return null
  const numbered = numberedEpisodes(listedFiles(release))
  const inSeason = (target: number | null) =>
    seriesFiles(
      numbered.filter(({ episode }) => episode.season === target),
      shape.titles,
    )
  const shifted = expected.map(number => number + shape.offset)
  const ranges = [
    { files: inSeason(shape.season), numbers: expected },
    { files: inSeason(null), numbers: shifted },
    { files: inSeason(1), numbers: shifted },
  ]
  for (const range of ranges) {
    const available = new Set(range.files.map(({ episode }) => episode.episode))
    if (!range.numbers.every(number => available.has(number))) continue
    const selected = new Set(range.numbers)
    return withFiles(
      release,
      uniqueFiles(range.files.filter(({ episode }) => selected.has(episode.episode))),
      expected.length,
    )
  }
  return null
}

/** How many episodes a release numbers ahead of episode 1 in a season: an episode 0. */
export function episodesNumberedAhead(release: ReleaseCandidate, season: number, titles: string[]): number {
  return new Set(
    seasonEpisodes(release, season, titles)
      .map(({ episode }) => episode.episode)
      .filter(number => number <= 0),
  ).size
}

/**
 * Episodes of the season's start that a release does not number among its regular episodes. A release that numbers
 * fewer episodes than the season's parts add up to, and none of them 0, lacks the season's leading episodes where the
 * season has any. In a season without them, a batch whose torrents file at least as many `S00` specials as it lacks
 * files AniList's episode 0 as a special. None otherwise, as a batch short of its last episodes lacks them at the end.
 */
function episodesLackedAtStart(release: ReleaseCandidate, numbers: number[], take: PartTake): number {
  const missing = take.total - numbers.length
  if (missing <= 0 || numbers[0] <= 0) return 0
  if (take.leading > 0) return Math.min(missing, take.leading)
  const specials = new Set(
    // The catalog may list only the season's own files, without the specials its torrents hold.
    numberedEpisodes(everyFile(release))
      .filter(({ episode }) => episode.explicit && episode.season === 0)
      .map(({ episode }) => episode.episode),
  )
  return specials.size >= missing ? missing : 0
}

/**
 * Episodes a release numbers ahead of a season's own because it numbers several seasons in one run, as "01"–"24"
 * does for two seasons of 12: `earlier`, the episodes of the title's earlier seasons that list the release too. None
 * unless the release numbers its episodes in one run, each once, and reaches the season's last episode after them,
 * which a release that labels each season, or holds several series numbered from 1, does not.
 */
function episodesAheadOfSeason(release: ReleaseCandidate, shape: SeasonShape, take: PartTake, earlier: number): number {
  if (earlier <= 0 || !numbersOneRun(release)) return 0
  const episodes = seasonEpisodes(release, shape.season, shape.titles)
  const numbered = distinctEpisodes(episodes)
  return numbered === uniqueFiles(episodes).length && numbered >= earlier + take.total ? earlier : 0
}

/**
 * The part's own episodes of a release: all of a part-sized upload, or the part's stretch of a larger batch. A batch's
 * stretch starts after the episodes it numbers ahead of the part, those of the season's earlier parts and of the
 * title's earlier seasons, and earlier by the episodes it lacks at the season's start. It holds only the episodes the
 * batch has, so two parts never take the same files. A release whose episodes cannot be told apart is taken whole, as
 * is a batch with none in the part's stretch, or one short of it that holds files of unread episodes.
 */
function partScope(release: ReleaseCandidate, shape: SeasonShape, take: PartTake): ReleaseCandidate {
  const listed = listedFiles(release)
  if (!take.episodes || take.episodes <= 0 || !listed.length) return release
  const episodes = seasonEpisodes(release, shape.season, shape.titles)
  const numbers = [...new Set(episodes.map(({ episode }) => episode.episode))].sort((left, right) => left - right)
  const lacked = episodesLackedAtStart(release, numbers, take)
  // The season's leading episodes are the first part's, so an upload that numbers none of them has the part without
  // them.
  const fewest = take.episodes - (shape.offset === 0 ? Math.min(lacked, take.leading) : 0)
  if (numbers.length < fewest) return release
  const offset = shape.offset + (release.episodes_ahead || 0)
  // A part-sized upload is already scoped to its cour, even when its episode numbering starts at one. Only a larger
  // batch is cut at the part's offset.
  const cut = (take.parts > 1 || offset > 0) && numbers.length > take.episodes
  const start = cut ? offset - lacked : 0
  const chosen = numbers.slice(Math.max(0, start), start + take.episodes)
  // A batch's first stretch is shorter by the episodes it lacks at the season's start.
  const stretch = start + take.episodes - Math.max(0, start)
  if (!chosen.length || (cut && chosen.length < stretch && holdsUnreadEpisodes(listed))) return release
  const selected = new Set(chosen)
  const files = uniqueFiles(episodes.filter(({ episode }) => selected.has(episode.episode)))
  // The catalog may already list only one season's files while the torrent holds other seasons or extras.
  const paths = new Set(files.map(file => normalizeTorrentPath(file.name)))
  if (everyFile(release).every(file => paths.has(normalizeTorrentPath(file.name)))) return release
  return withFiles(release, files, chosen.length)
}

/**
 * A listed release as the season compares it before a target is picked: a split season's release is already its
 * own episodes, a season's or part's release is its season files. It carries the size of one of its episodes and,
 * where `fit` is given, the episode order it does not fit, judged on the release as listed. `earlier` is the episodes
 * of the title's earlier seasons that list the release too; a release that numbers them and the season in one run
 * carries them as the episodes it numbers ahead. Null when a split season's episodes are not all in the release, which
 * then is not listed for that season.
 */
export function listForSeason(
  release: ReleaseCandidate,
  shape: SeasonShape,
  fit?: EpisodeFit,
  earlier = 0,
): ReleaseCandidate | null {
  const misfit = fit ? episodeMisfit(release, shape.season, shape.titles, fit) : undefined
  const listed = 'split' in shape.take ? splitScope(release, shape, shape.take.split) : release
  if (!listed) return null
  const count = 'split' in shape.take ? shape.take.split.length : shape.take.episodes
  const ahead = 'split' in shape.take ? 0 : episodesAheadOfSeason(release, shape, shape.take, earlier)
  return {
    ...listed,
    episode_bytes: episodeBytes(release, count, shape.season, shape.titles),
    ...(ahead ? { episodes_ahead: ahead } : {}),
    ...(misfit ? { episode_misfit: misfit } : {}),
  }
}

/**
 * The season scope of a release `listForSeason` listed: the files the season takes of it, and their size and episode
 * count. A release whose numbering does not fit the episode order takes no files, as it is never downloaded.
 */
export function seasonScope(release: ReleaseCandidate, shape: SeasonShape): ReleaseCandidate {
  if (release.episode_misfit) {
    const { selected_files: _selected, ...unscoped } = release
    return unscoped
  }
  return 'split' in shape.take ? release : partScope(release, shape, shape.take)
}

/** The torrents a release's season scope takes files of: all of them unless it selects files of only some. */
export function scopeHashes(release: Pick<ReleaseCandidate, 'info_hashes' | 'selected_files' | 'torrent_files'>) {
  return planTorrents([{ release, category: '' }]).map(torrent => torrent.hash)
}
