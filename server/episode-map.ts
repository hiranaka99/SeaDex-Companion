// The episode map: which Sonarr episode each file of a release is, and which of its files a SeaDex entry's episodes
// take. Pure: it reads no network, no clock and no library state.

import {
  CREDITLESS,
  VIDEO_FILE,
  episodeFromFilename,
  episodeName,
  episodeTitle,
  type ParsedEpisode,
} from '../shared/releases.js'
import type { EpisodeMisfit } from '../shared/contracts.js'
import type { SonarrEpisode } from './types.js'

export type ListedFile = { name: string; length: number }
export interface EpisodeFile {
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
export const holdsUnreadEpisodes = (files: ListedFile[]): boolean =>
  files.some(
    file =>
      VIDEO_FILE.test(file.name) &&
      !CREDITLESS.test(file.name) &&
      !inExtrasFolder(file.name) &&
      !episodeFromFilename(file.name),
  )

/**
 * Whether a release's videos are all no regular episode by their own names: it has video files, and each is an `S00`
 * special, in an extras folder, or a creditless opening or ending. A video whose episode cannot be read may be any
 * episode, so a release holding one is not.
 */
export const holdsOnlySpecials = (files: ListedFile[]): boolean => {
  const videos = files.filter(file => VIDEO_FILE.test(file.name) && !CREDITLESS.test(file.name))
  return (
    files.some(file => VIDEO_FILE.test(file.name)) &&
    !numberedEpisodes(videos).some(item => item.episode.season !== 0) &&
    !holdsUnreadEpisodes(files)
  )
}

/**
 * The regular episode files of a release: files in extras folders, creditless openings and endings, and files with
 * no whole episode number are set aside, and explicitly labelled episodes win over unlabelled numbers.
 */
export function numberedEpisodes(files: ListedFile[]): EpisodeFile[] {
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
 * A multi-series release numbers each series from 1, so one episode names files of several series: "To LOVE-Ru 03"
 * and "To LOVE-Ru Darkness 03". When one episode, by default the number a file carries, holds files of different
 * series titles, keeps the files of the series whose title is most like one of `titles`. Keeps every file when no
 * episode holds several series, or when no series title stands out.
 */
export function seriesFiles<File extends EpisodeFile>(
  files: File[],
  titles: string[],
  episodeOf: (file: File) => number | string = item => item.episode.episode,
): File[] {
  const seriesOf = new Map(files.map(item => [item, [...titleWords(episodeTitle(item.file.name) || '')].join(' ')]))
  const seriesByEpisode = new Map<number | string, Set<string>>()
  for (const [item, series] of seriesOf)
    seriesByEpisode.set(episodeOf(item), (seriesByEpisode.get(episodeOf(item)) || new Set()).add(series))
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

/** A Sonarr episode, by its season and its number in that season. */
export interface EpisodeRef {
  season: number
  episode: number
}

/**
 * Where a release's SeaDex entry stands in Sonarr, the only thing the caller says about AniList: the Sonarr `season`
 * and the `episodes` of it the entry covers (the whole season, one part of it, or the season's share of a split
 * season). A split season's entry that starts in an earlier Sonarr season gives `entryStart`, the place of the
 * entry's first episode among the series' regular episodes in season and episode order, counted from 1.
 */
export interface EpisodeAnchor {
  season: number
  episodes: number[]
  entryStart?: number
}

export interface EpisodeMapInput {
  /** Every file the release lists. */
  files: ListedFile[]
  /** Every episode Sonarr lists for the series, specials included. */
  episodes: SonarrEpisode[]
  anchor: EpisodeAnchor
  /**
   * Titles of the season's own series, the part's AniList title and Sonarr's titles for the season, which pick its
   * files of a multi-series release.
   */
  titles?: string[]
  /**
   * The Sonarr seasons other than the anchor's whose SeaDex entry lists the same source as the release: the evidence
   * that it is a multi-season batch, whose numbering may run past a season's end into them.
   */
  alsoListedFor?: number[]
  /**
   * AniList's episode count for the release's entry, summed over the parts that list the release. A release shorter
   * than the season that numbers exactly this many combines two episodes in each file, which Sonarr's episodes
   * cannot show.
   */
  anilistEpisodes?: number
  /** The series' episode order, when Sonarr reports one, which a misfit names. */
  episodeOrder?: string
}

export interface PlacedFile {
  file: ListedFile
  /** The Sonarr episode the file is; null for a file that is no episode the series has. */
  episode: EpisodeRef | null
}

export interface EpisodeMap {
  /** Every file of the release, in the order given, with the Sonarr episode it is. */
  files: PlacedFile[]
  /** The files the entry's episodes take: those placed on them, or every file when the release is taken whole. */
  taken: ListedFile[]
  /**
   * Whether the release is taken whole: none of its files can be placed on the anchor's episodes, and it holds a
   * video file whose episode cannot be read.
   */
  whole: boolean
  /** The anchor's episodes no file is placed on. A split season lists no release that lacks any of its episodes. */
  missing: number[]
  /** Set when the release's numbering does not fit the series' episode order, with the counts that disagree. */
  misfit?: EpisodeMisfit
}

/**
 * An episode as one string, `season:episode`, to look it up or count it once: a Sonarr episode, or one a file name
 * gives, whose season is null when the name has no label.
 */
export const episodeKey = (episode: { season: number | null; episode: number }) =>
  `${episode.season}:${episode.episode}`

/** A series' regular Sonarr episodes, in season and episode order: every episode outside season 0. */
export const regularEpisodes = (episodes: SonarrEpisode[]): SonarrEpisode[] =>
  episodes
    .filter(episode => episode.season > 0 && episode.episode > 0)
    .sort((left, right) => left.season - right.season || left.episode - right.episode)

/** Sonarr's regular episodes of one series in season and episode order, ready for lookups. */
interface EpisodeIndex {
  regular: SonarrEpisode[]
  specials: SonarrEpisode[]
  /** The place in `regular` of each season's last episode. */
  seasonEnd: Map<number, number>
  /** Each regular episode's place in `regular`, by `season:episode`. */
  place: Map<string, number>
  byAbsolute: Map<number, SonarrEpisode>
}

function episodeIndex(episodes: SonarrEpisode[]): EpisodeIndex {
  const regular = regularEpisodes(episodes)
  return {
    regular,
    specials: episodes.filter(episode => episode.season === 0),
    seasonEnd: new Map(regular.map((episode, place) => [episode.season, place])),
    place: new Map(regular.map((episode, place) => [episodeKey(episode), place])),
    byAbsolute: new Map(regular.flatMap(episode => (episode.absolute ? [[episode.absolute, episode] as const] : []))),
  }
}

/** One way a release can number its episodes: the Sonarr episode each of its files is under it. */
type Numbering = (file: EpisodeFile) => SonarrEpisode | null

/**
 * The ways a release can number its episodes, in the order they win a tie:
 * - as Sonarr numbers them: a label `S02E05` is that episode, and an unlabelled number is the absolute number;
 * - counted from the first episode of the entry's Sonarr season ("Show S2 - 01"), or of the entry itself when it
 *   starts in an earlier season;
 * - counted from the first episode of the anchor itself, a later part ("Show Part 2 - 01"), but not of a split
 *   season's share.
 * Counted from a start, a season label counts only when it is the release's own season, `primary`.
 *
 * A label or a count that runs past a season's end runs on into the next seasons only as a multi-season batch, with
 * `listed`, the seasons whose SeaDex entries list the release, as evidence. Labels run on only when every season
 * other than the anchor's that the release then has files of is listed. A count from a start runs on past the
 * anchor's season only into listed seasons; the seasons up to the anchor's are the entry's own.
 */
function numberings(
  index: EpisodeIndex,
  anchor: EpisodeAnchor,
  numbered: EpisodeFile[],
  primary: number | null,
  listed: Set<number>,
): Numbering[] {
  const known = (season: number) => season === anchor.season || listed.has(season)
  const exact: Numbering = ({ episode }) => {
    if (episode.season === null) return index.byAbsolute.get(episode.episode) ?? null
    const place = index.place.get(episodeKey({ season: episode.season, episode: episode.episode }))
    return place === undefined ? null : index.regular[place]
  }
  // A label past its season's end, as the next seasons' episodes.
  const pastEnd: Numbering = ({ episode }) => {
    if (episode.season === null) return null
    const start = index.place.get(episodeKey({ season: episode.season, episode: 1 }))
    const end = index.seasonEnd.get(episode.season)
    if (start === undefined || end === undefined || start + episode.episode - 1 <= end) return null
    return index.regular[start + episode.episode - 1] ?? null
  }
  const runOn: Numbering = item => exact(item) ?? pastEnd(item)
  const runsOn =
    numbered.some(item => !exact(item) && pastEnd(item)) &&
    numbered.every(item => {
      const to = runOn(item)
      return !to || known(to.season)
    })
  const sonarr = runsOn ? runOn : exact
  const evidenced = (from: number, to: SonarrEpisode) => {
    for (let season = from; season <= to.season; season++) if (!known(season)) return false
    return true
  }
  const countedFrom =
    (start: number): Numbering =>
    ({ episode }) => {
      if (episode.episode < 1 || (episode.season !== null && episode.season !== primary)) return null
      const to = index.regular[start + episode.episode - 1]
      return to && (to.season <= anchor.season || evidenced(anchor.season + 1, to)) ? to : null
    }
  const { entryStart, partStart } = starts(index, anchor)
  return [
    sonarr,
    ...(entryStart === undefined ? [] : [countedFrom(entryStart)]),
    // A split season's share is no part with an upload of its own: a count from its start would read the start of a
    // whole-series encode as its episodes.
    ...(partStart === undefined || partStart === entryStart || anchor.entryStart !== undefined
      ? []
      : [countedFrom(partStart)]),
  ]
}

/** Where the anchor's entry and the anchor itself start, as places in the series' regular episodes. */
function starts(index: EpisodeIndex, anchor: EpisodeAnchor) {
  const seasonStart = index.place.get(episodeKey({ season: anchor.season, episode: 1 }))
  return {
    entryStart: anchor.entryStart === undefined ? seasonStart : anchor.entryStart - 1,
    partStart: index.place.get(episodeKey({ season: anchor.season, episode: anchor.episodes[0] })),
  }
}

/** The days up to the air date of an entry's first episode in which its episode 0 may air as a special. */
const LEADING_DAYS = 14
const DAY = 86_400_000

/**
 * The special an entry's leading-episode file is: the one whose title matches the episode title the file names after
 * its episode number, one holding every word of the other ("Initium Iter" and "Episode 0 Initium Iter"), or else the
 * only special airing in the `LEADING_DAYS` up to the air date of the entry's first episode. Null when neither picks
 * out one special: a title that matches several specials places the file on none.
 */
function leadingSpecial(index: EpisodeIndex, file: ListedFile, first: SonarrEpisode | undefined): SonarrEpisode | null {
  const named = titleWords(episodeName(file.name) || '')
  const holds = (outer: Set<string>, inner: Set<string>) => inner.size > 0 && [...inner].every(word => outer.has(word))
  const byTitle = index.specials.filter(special => {
    const title = titleWords(special.title || '')
    return holds(named, title) || holds(title, named)
  })
  if (byTitle.length) return byTitle.length === 1 ? byTitle[0] : null
  const aired = Date.parse(first?.air_date || '')
  const near = index.specials.filter(special => {
    const ahead = (aired - Date.parse(special.air_date || '')) / DAY
    return ahead >= 0 && ahead <= LEADING_DAYS
  })
  return near.length === 1 ? near[0] : null
}

/** The season a release labels most of its regular episodes with, preferring the anchor's own; null for none. */
function primarySeason(numbered: EpisodeFile[], season: number): number | null {
  const frequency = new Map<number, number>()
  for (const { episode } of numbered)
    if (episode.season !== null) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  if (frequency.has(season)) return season
  return [...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null
}

/** Whether one score beats another: the first criterion they differ on is higher. */
const outscores = (left: number[], right: number[]): boolean =>
  (left.map((value, at) => value - right[at]).find(Boolean) ?? 0) > 0

/**
 * Maps a release's files onto Sonarr's episodes and says which of them the anchor's episodes take.
 *
 * A release numbers its episodes one way throughout. Of the ways it can, the one kept covers most of the anchor's
 * episodes; then places most files on any episode; then places most of them in the anchor's own season. A tie goes
 * to the way listed first in `numberings`. Where files of several series land on one episode, only the series
 * named like the season's `titles` keeps its files (`seriesFiles`).
 *
 * The file the release numbers 0 in the entry's own numbering, where its 1 is the entry's first episode, is the
 * entry's leading-episode file. It never takes a regular episode's place: it is placed on a special by
 * `leadingSpecial`, or nowhere, and only the entry's first part takes it.
 */
export function mapEpisodes({
  files,
  episodes,
  anchor,
  titles = [],
  alsoListedFor = [],
  anilistEpisodes,
  episodeOrder,
}: EpisodeMapInput): EpisodeMap {
  const index = episodeIndex(episodes)
  const numbered = numberedEpisodes(files).filter(({ episode }) => episode.season !== 0)
  const target = new Set(anchor.episodes.map(episode => episodeKey({ season: anchor.season, episode })))
  const primary = primarySeason(numbered, anchor.season)
  const tried = numberings(index, anchor, numbered, primary, new Set(alsoListedFor)).map(numbering => {
    const landed = numbered.flatMap(item => {
      const to = numbering(item)
      return to ? [{ ...item, to }] : []
    })
    // Where files of several series land on one episode, the season's own series keeps its files.
    const placed = new Map(
      seriesFiles(landed, titles, item => episodeKey(item.to)).map(item => [item.file, item.to] as const),
    )
    const distinct = (keep: (episode: SonarrEpisode) => boolean) =>
      new Set([...placed.values()].filter(keep).map(episodeKey)).size
    return {
      numbering,
      placed,
      score: [
        distinct(episode => target.has(episodeKey(episode))),
        distinct(() => true),
        distinct(episode => episode.season === anchor.season),
      ],
    }
  })
  const best = tried.reduce((chosen, numbering) => (outscores(numbering.score, chosen.score) ? numbering : chosen))
  const { entryStart, partStart } = starts(index, anchor)
  const first = entryStart === undefined ? undefined : index.regular[entryStart]
  // The entry's leading-episode file: the one it numbers 0 where its episode 1 is the entry's first episode.
  const leadingFiles = seriesFiles(
    numbered.filter(
      item =>
        item.episode.episode === 0 &&
        (item.episode.season === null || item.episode.season === primary) &&
        first !== undefined &&
        best.numbering({ ...item, episode: { ...item.episode, episode: 1 } }) === first,
    ),
    titles,
    () => 0,
  )
  const leading = leadingFiles.length === 1 ? leadingFiles[0].file : undefined
  const special = leading && leadingSpecial(index, leading, first)
  const placed = files.map(file => {
    const to = file === leading ? special : best.placed.get(file)
    return { file, episode: to ? { season: to.season, episode: to.episode } : null }
  })
  const own = ({ episode }: PlacedFile) => episode !== null && target.has(episodeKey(episode))
  // A file whose episode cannot be read may be any episode of the entry.
  const whole = !placed.some(own) && holdsUnreadEpisodes(files)
  // The leading episode is the first part's.
  const takesLeading = Boolean(special) && partStart === entryStart
  const taken = placed.flatMap(item => (own(item) || (takesLeading && item.file === leading) ? [item.file] : []))
  // The fit is judged on the season the release is read in for the anchor, so a batch's other seasons never
  // exclude it here.
  const primaryFiles = numbered.filter(({ episode }) => episode.season === primary)
  const misfit = episodeMisfit(
    index,
    anchor,
    seriesFiles(primaryFiles, titles),
    primaryFiles,
    best.placed,
    anilistEpisodes,
  )
  return {
    files: placed,
    taken: whole ? files : taken,
    whole,
    missing: anchor.episodes.filter(
      episode => !placed.some(item => item.episode?.season === anchor.season && item.episode.episode === episode),
    ),
    ...(misfit ? { misfit: { ...misfit, ...(episodeOrder ? { episode_order: episodeOrder } : {}) } } : {}),
  }
}

/** Regular episodes a release may number beyond or short of the series and still fit: a special or a skipped recap. */
const FIT_ALLOWANCE = 2

/**
 * Whether a release's numbering does not fit the series' episode order, judged on the season the release is read in
 * for the anchor, its primary season, as `labels` holds only that season's labelled files:
 * - it labels episodes `SxxEyy` of a season Sonarr has beyond the last episode the look-up can place, more than
 *   `FIT_ALLOWANCE` of them, so its labels name episodes the series does not hold. An unlabelled number never
 *   misfits this way, nor does a label of another season the release holds;
 * - it numbers exactly AniList's count, more than `FIT_ALLOWANCE` short of the anchor's episodes and of the season,
 *   so each of its files combines episodes.
 * The counts are the episodes the release numbers its own season with, `own` (of a multi-series release, those of
 * the season's own series), and the episodes the series has where the entry stands: the anchor's season, from the
 * entry's start when it starts in an earlier one.
 */
function episodeMisfit(
  index: EpisodeIndex,
  anchor: EpisodeAnchor,
  own: EpisodeFile[],
  labels: EpisodeFile[],
  placed: Map<ListedFile, SonarrEpisode>,
  anilistEpisodes: number | undefined,
): EpisodeMisfit | undefined {
  const beyond = new Set(
    labels.flatMap(({ file, episode }) => {
      if (episode.season === null || episode.episode < 1 || !index.seasonEnd.has(episode.season) || placed.has(file))
        return []
      const labelled = episodeKey({ season: episode.season, episode: episode.episode })
      return index.place.has(labelled) ? [] : [labelled]
    }),
  )
  const count = new Set(own.map(({ episode }) => episode.episode)).size
  const start = anchor.entryStart === undefined ? undefined : anchor.entryStart - 1
  const seriesEpisodes = index.regular.filter(
    (episode, place) =>
      episode.season === anchor.season || (start !== undefined && place >= start && episode.season < anchor.season),
  ).length
  const combined =
    count > 0 && count === anilistEpisodes && count < Math.min(anchor.episodes.length, seriesEpisodes) - FIT_ALLOWANCE
  return beyond.size > FIT_ALLOWANCE || combined
    ? { release_episodes: count, series_episodes: seriesEpisodes }
    : undefined
}
