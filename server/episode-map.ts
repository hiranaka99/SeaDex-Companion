// The episode map: which Sonarr episode each file of a release is, and which of its files a SeaDex entry's episodes
// take. Pure: it reads no network, no clock and no library state.

import { boundedMemo } from '../shared/bounded-memo.js'
import {
  CREDITLESS,
  FILE_NAME_MEMO_LIMIT,
  VIDEO_FILE,
  episodeFromFilename,
  episodeTitle,
  type ParsedEpisode,
} from '../shared/releases.js'
import type { EpisodeMisfit } from '../shared/contracts.js'
import type { ReleaseCandidate, SonarrEpisode } from './types.js'

export type ListedFile = { name: string; length: number }
export interface EpisodeFile {
  file: ListedFile
  /** The episode as the file's name reads, shared by every reading of the name, so never changed. */
  episode: Readonly<ParsedEpisode>
}

/** Folders of bonus content; their files are never regular episodes, whatever numbers their names carry. */
const EXTRAS_FOLDER = /^(?:extras?|specials?|bonus(?:es)?|nc(?:op|ed)?s?|menus?)$/i

/** The separator of a path's folders. */
const PATH_SEPARATOR = /[\\/]/

const inExtrasFolder = (name: string): boolean =>
  name
    .split(PATH_SEPARATOR)
    .slice(0, -1)
    .some(folder => EXTRAS_FOLDER.test(folder.trim()))

/** Whether a video file may be a regular episode by where it sits and what it is: not creditless nor an extra. */
const episodeVideo = (name: string): boolean => VIDEO_FILE.test(name) && !CREDITLESS.test(name) && !inExtrasFolder(name)

/** Whether a release holds a video file whose episode cannot be read, which may be any episode of the season. */
export const holdsUnreadEpisodes = (files: ListedFile[]): boolean =>
  files.some(file => episodeVideo(file.name) && !episodeFromFilename(file.name))

/**
 * Whether a release's videos are all no regular episode by their own names: it has video files, and each is an `S00`
 * special, in an extras folder, or a creditless opening or ending. A video whose episode cannot be read may be any
 * episode, so a release holding one is not. A fractional episode is no regular one (`numberedEpisodes`), and is read.
 */
export const holdsOnlySpecials = (files: ListedFile[]): boolean => {
  let videos = false
  for (const file of files) {
    if (!VIDEO_FILE.test(file.name)) continue
    videos = true
    if (!episodeVideo(file.name)) continue
    const episode = episodeFromFilename(file.name)
    if (!episode || (episode.season !== 0 && Number.isInteger(episode.episode))) return false
  }
  return videos
}

/** The ways a file names its episode, in the order they win a tie: with a season label, in words, by number alone. */
const NAMINGS = ['labelled', 'named', 'numbered'] as const

/** How a file names its episode: "S01E05" or "1x05" is labelled, "Episode 5" or "E05" named, "- 05" numbered. */
const naming = ({ episode }: EpisodeFile): (typeof NAMINGS)[number] =>
  !episode.explicit ? 'numbered' : episode.season === null ? 'named' : 'labelled'

/**
 * The regular episode files of a release: files in extras folders, creditless openings and endings, and files with
 * no whole episode number are set aside. A release names its regular episodes one way, so of the files that name
 * theirs with a season label, in words or by number alone, only those of the most common way are episodes: the few
 * named another way are extras ("Show.Storyboard.03" beside "Show.S01E03", "Episode 05 Audition" beside "Show - 05").
 * Files labelled as `S00` specials are kept either way.
 */
export function numberedEpisodes(files: ListedFile[]): EpisodeFile[] {
  const parsed = files.flatMap(file => {
    if (inExtrasFolder(file.name)) return []
    const episode = episodeFromFilename(file.name)
    return episode && Number.isInteger(episode.episode) ? [{ file, episode }] : []
  })
  // An `S00` special says nothing about how the regular episodes are named.
  const count = { labelled: 0, named: 0, numbered: 0 }
  for (const item of parsed) if (item.episode.season !== 0) count[naming(item)]++
  const common = NAMINGS.reduce((most, way) => (count[way] > count[most] ? way : most))
  return parsed.filter(item => item.episode.season === 0 || naming(item) === common)
}

/** What separates a title's words: anything but a letter or a digit. */
const WORD_SEPARATOR = /[^\p{L}\p{N}]+/u
/** An ordinal written with its digits, "2nd". */
const ORDINAL = /^(\d+)(?:st|nd|rd|th)$/
/** The dots, underscores and spaces a written title reads as one space. */
const TITLE_SPACING = /[\s._]+/g

/**
 * The words of a title, so "To LOVE-Ru: Darkness" and "To LOVE-Ru Darkness" compare as the same title. An ordinal
 * reads as its number, as AniList's "Darkness 2" names the series a release calls "Darkness 2nd".
 */
function titleWords(title: string): Set<string> {
  return new Set(
    title
      .normalize('NFKD')
      .toLowerCase()
      .split(WORD_SEPARATOR)
      .filter(Boolean)
      .map(word => word.replace(ORDINAL, '$1')),
  )
}

/**
 * How alike two titles are: the share of all their words that both have. Two titles of the same words run together
 * or spaced apart are the same title, as "To Heart" is AniList's "ToHeart".
 */
function titleLikeness(left: Set<string>, right: Set<string>): number {
  if (left.size && [...left].join('') === [...right].join('')) return 1
  const shared = [...left].filter(word => right.has(word)).length
  return shared / (left.size + right.size - shared || 1)
}

/**
 * A title as written, to tell one series from another: in lower case, its dots, underscores and spaces as single
 * spaces. Punctuation stays, as it is all that tells "New Game!" from "New Game!!".
 */
const writtenTitle = (title: string): string => title.normalize('NFKD').toLowerCase().replace(TITLE_SPACING, ' ').trim()

/**
 * The series a file name gives ahead of its episode number, as written, read once while the name is remembered: each
 * way of numbering `mapEpisodes` tries asks for the series of the same files.
 */
const writtenSeries = boundedMemo(FILE_NAME_MEMO_LIMIT, (name: string): string =>
  writtenTitle(episodeTitle(name) || ''),
)

/** The series a file names ahead of its episode number, as written. */
const fileSeries = (item: EpisodeFile): string => writtenSeries(item.file.name)

/**
 * A multi-series release numbers each series from 1, so one episode names files of several series: "To LOVE-Ru 03"
 * and "To LOVE-Ru Darkness 03". When one episode, by default the number a file carries, holds files of different
 * series titles, keeps the files of the series whose title is most like one of `titles`: by the words they share,
 * and of the series equally alike, the one written exactly as one of the titles. Keeps every file when no episode
 * holds several series or no series is like any title, and the files of each series that ties when none stands out.
 */
export function seriesFiles<File extends EpisodeFile>(
  files: File[],
  titles: string[],
  episodeOf: (file: File) => number | string = item => item.episode.episode,
): File[] {
  const seriesOf = new Map(files.map(item => [item, fileSeries(item)]))
  const seriesByEpisode = new Map<number | string, Set<string>>()
  for (const [item, series] of seriesOf)
    seriesByEpisode.set(episodeOf(item), (seriesByEpisode.get(episodeOf(item)) || new Set()).add(series))
  if (![...seriesByEpisode.values()].some(series => series.size > 1)) return files
  const wanted = titles.map(title => ({ written: writtenTitle(title), words: titleWords(title) }))
  const ranked = [...new Set(seriesOf.values())].map(series => ({
    series,
    likeness: Math.max(0, ...wanted.map(title => titleLikeness(titleWords(series), title.words))),
    exact: wanted.some(title => title.written === series),
  }))
  const most = Math.max(...ranked.map(series => series.likeness))
  if (!most) return files
  const alike = ranked.filter(series => series.likeness === most)
  const kept = new Set(
    (alike.some(series => series.exact) ? alike.filter(series => series.exact) : alike).map(found => found.series),
  )
  return files.filter(item => kept.has(seriesOf.get(item) ?? ''))
}

/** The version suffix after an episode's number, "07v2". */
const FILE_VERSION = /\d[ ._]?v(\d{1,2})(?!\d)/i

/** The version a re-released file carries after its episode number ("07v2" is 2); 1 for a file without one. */
const fileVersion = (name: string): number =>
  Number((name.split(PATH_SEPARATOR).pop() || '').match(FILE_VERSION)?.[1] ?? 1)

/**
 * One file of a series for each episode, where several of one series land on it: the latest version ("07v2" over
 * "07"), then the shortest name, as a variant adds to it ("13 (Extended)", "13 Director's Cut", "01 [TV Ver.]"), then
 * the first by name. The files given up are placed nowhere. Files of different series are told apart by
 * `seriesFiles`, never here.
 */
function oneFileEach<File extends EpisodeFile>(files: File[], episodeOf: (file: File) => string): File[] {
  const preferred = (left: File, right: File): boolean => {
    const [leftName, rightName] = [left.file.name, right.file.name]
    return (
      fileVersion(leftName) - fileVersion(rightName) > 0 ||
      (fileVersion(leftName) === fileVersion(rightName) &&
        (leftName.length < rightName.length || (leftName.length === rightName.length && leftName < rightName)))
    )
  }
  const chosen = new Map<string, File>()
  for (const item of files) {
    // An episode's key holds no NUL, so the first one ends it.
    const key = `${episodeOf(item)}\0${fileSeries(item)}`
    const held = chosen.get(key)
    if (!held || preferred(item, held)) chosen.set(key, item)
  }
  const kept = new Set(chosen.values())
  return files.filter(item => kept.has(item))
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
 * entry's first episode among the series' regular episodes in season and episode order, counted from 1. The first
 * part of a season with leading episodes gives them as `leading`, the specials Sonarr files them as in its absolute
 * order (see `leadingSpecials` in `server/season-layout.ts`).
 */
export interface EpisodeAnchor {
  season: number
  episodes: number[]
  entryStart?: number
  leading?: EpisodeRef[]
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
  /**
   * The Sonarr episode the file is, the first of them when it holds several; null for a file that is no episode the
   * series has.
   */
  episode: EpisodeRef | null
  /** The further episodes of a file that holds several ("S01E14-E15" is also episode 15), in order. */
  also?: EpisodeRef[]
}

/** Every Sonarr episode a placed file holds. */
export const heldEpisodes = (placed: PlacedFile): EpisodeRef[] =>
  placed.episode ? [placed.episode, ...(placed.also || [])] : []

export interface EpisodeMap {
  /** Every file of the release, in the order given, with the Sonarr episode it is. */
  files: PlacedFile[]
  /**
   * The files the entry's episodes take: those holding any of them, or every file when the release is taken whole.
   */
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

/** Every file a release lists, or every file of its torrents when it lists none. */
export const listedFiles = (release: Pick<ReleaseCandidate, 'source_files' | 'torrent_files'>): ListedFile[] =>
  release.source_files?.length ? release.source_files : release.torrent_files?.flatMap(torrent => torrent.files) || []

/** An episode as a file name gives it: its number with its season label, or with none when the name has no label. */
export interface LabelledEpisode {
  season: number | null
  episode: number
}

/**
 * A release's episodes as its file names give them, each with its season label, so `S01E01` and `S02E01` are two
 * episodes. They tell the complementary uploads of a whole SeaDex entry from overlapping ones.
 */
export function labelledEpisodes(release: Pick<ReleaseCandidate, 'source_files' | 'torrent_files'>): LabelledEpisode[] {
  const episodes = new Map<string, LabelledEpisode>()
  for (const { episode } of numberedEpisodes(listedFiles(release)))
    episodes.set(episodeKey(episode), { season: episode.season, episode: episode.episode })
  return [...episodes.values()].sort(byLabelledEpisode)
}

/** Orders episodes as file names give them by season, unlabelled ones first, then by number. */
export const byLabelledEpisode = (left: LabelledEpisode, right: LabelledEpisode): number =>
  (left.season ?? -1) - (right.season ?? -1) || left.episode - right.episode

/** A series' regular Sonarr episodes, in season and episode order: every episode outside season 0. */
export const regularEpisodes = (episodes: SonarrEpisode[]): SonarrEpisode[] =>
  episodes
    .filter(episode => episode.season > 0 && episode.episode > 0)
    .sort((left, right) => left.season - right.season || left.episode - right.episode)

/** Sonarr's regular episodes of one series in season and episode order, ready for lookups. */
interface EpisodeIndex {
  regular: SonarrEpisode[]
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
    seasonEnd: new Map(regular.map((episode, place) => [episode.season, place])),
    place: new Map(regular.map((episode, place) => [episodeKey(episode), place])),
    byAbsolute: new Map(regular.flatMap(episode => (episode.absolute ? [[episode.absolute, episode] as const] : []))),
  }
}

/** One way a release can number its episodes: the Sonarr episode each of its files is under it. */
type Numbering = (file: EpisodeFile) => SonarrEpisode | null

/** A way of numbering as `mapEpisodes` tries it. */
interface NumberingWay {
  numbering: Numbering
  /**
   * Set on a way that wins only by covering more of the anchor's episodes than the others: the files it places
   * elsewhere say nothing for it.
   */
  byCoverageAlone?: boolean
}

/** The ways a release can number its episodes, and the labels its batch of several seasons explains. */
interface Numberings {
  ways: NumberingWay[]
  /**
   * Whether a file is labelled past its season's end into a season that lists the release, as a multi-season batch
   * numbers on: such a label names an episode the series holds, wherever the file is placed.
   */
  runsIntoListed: (file: EpisodeFile) => boolean
}

/**
 * The ways a release can number its episodes, in the order they win a tie:
 * - as Sonarr numbers them: a label `S02E05` is that episode, and an unlabelled number is the absolute number. A
 *   number behind a group's own season tag ("Show S2 - 05") is that season's episode, or the absolute number when
 *   the season has no such episode and the absolute one is in it ("Show S2 - 13" where season 2 starts at 13);
 * - counted through the series' regular episodes, where Sonarr's absolute numbers are not that count, as TVDB
 *   numbers some specials among them ("Show - 26" is the first episode of a second season after a first of 25,
 *   whatever absolute number TVDB gives it). A release may as well follow TVDB and number the special, so this way
 *   wins only by covering more of the anchor's episodes;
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
): Numberings {
  const known = (season: number) => season === anchor.season || listed.has(season)
  const exact: Numbering = ({ episode }) => {
    if (episode.season === null) return index.byAbsolute.get(episode.episode) ?? null
    const place = index.place.get(episodeKey({ season: episode.season, episode: episode.episode }))
    if (place !== undefined) return index.regular[place]
    // A group's own season tag stands ahead of an unlabelled number, which may count on from the earlier seasons.
    const absolute = episode.explicit ? undefined : index.byAbsolute.get(episode.episode)
    return absolute?.season === episode.season ? absolute : null
  }
  // A label past its season's end, as the next seasons' episodes.
  const pastEnd: Numbering = ({ episode }) => {
    if (episode.season === null) return null
    const start = index.place.get(episodeKey({ season: episode.season, episode: 1 }))
    const end = index.seasonEnd.get(episode.season)
    if (start === undefined || end === undefined || start + episode.episode - 1 <= end) return null
    return index.regular[start + episode.episode - 1] ?? null
  }
  // A label that runs past its season's end never takes an episode another file names outright: "S01E13" of a
  // season of 12 is no episode 1 of a season 2 the release labels "S02E01".
  const named = new Set(
    numbered.flatMap(item => {
      const to = exact(item)
      return to ? [episodeKey(to)] : []
    }),
  )
  const runOn: Numbering = item => {
    const to = exact(item) ?? pastEnd(item)
    return to && (exact(item) || !named.has(episodeKey(to))) ? to : null
  }
  const runsOn =
    numbered.some(item => !exact(item) && runOn(item)) &&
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
  // Sonarr's absolute numbers are not always the count of the regular episodes: TVDB numbers some specials among
  // them. Where they differ, an unlabelled number may be either.
  const throughSeries: Numbering = ({ episode }) =>
    episode.season === null && episode.episode >= 1 ? (index.regular[episode.episode - 1] ?? null) : null
  const countsSpecials = index.regular.some((episode, place) => episode.absolute !== place + 1)
  const { entryStart, partStart } = starts(index, anchor)
  const ways: NumberingWay[] = [
    { numbering: sonarr },
    ...(countsSpecials ? [{ numbering: throughSeries, byCoverageAlone: true }] : []),
    ...(entryStart === undefined ? [] : [{ numbering: countedFrom(entryStart) }]),
    // A split season's share is no part with an upload of its own: a count from its start would read the start of a
    // whole-series encode as its episodes.
    ...(partStart === undefined || partStart === entryStart || anchor.entryStart !== undefined
      ? []
      : [{ numbering: countedFrom(partStart) }]),
  ]
  return {
    ways,
    runsIntoListed: item => {
      const to = exact(item) ? null : pastEnd(item)
      return to !== null && to.season !== anchor.season && known(to.season)
    },
  }
}

/** Where the anchor's entry and the anchor itself start, as places in the series' regular episodes. */
function starts(index: EpisodeIndex, anchor: EpisodeAnchor) {
  const seasonStart = index.place.get(episodeKey({ season: anchor.season, episode: 1 }))
  return {
    entryStart: anchor.entryStart === undefined ? seasonStart : anchor.entryStart - 1,
    partStart: index.place.get(episodeKey({ season: anchor.season, episode: anchor.episodes[0] })),
  }
}

/**
 * The release's file for each of the anchor's leading specials, by the special it is: the file labelled as it, or
 * for the special directly before the season, the file the release numbers 0 where `numbering` puts its 1 on the
 * entry's first episode. Of a multi-series release, only the season's own series counts (`seriesFiles`). A special
 * that more than one file names gets none. `episodeFiles` are the release's numbered files as `numberedEpisodes`
 * reads them, `S00` labels included, and `numbered` its regular ones of them.
 */
function leadingFiles(
  index: EpisodeIndex,
  anchor: EpisodeAnchor,
  episodeFiles: EpisodeFile[],
  numbered: EpisodeFile[],
  primary: number | null,
  numbering: Numbering,
  titles: string[],
): Map<ListedFile, EpisodeRef> {
  const leading = anchor.leading || []
  if (!leading.length) return new Map()
  const { entryStart } = starts(index, anchor)
  const first = entryStart === undefined ? undefined : index.regular[entryStart]
  const numberedZero = numbered.flatMap(item =>
    item.episode.episode === 0 &&
    (item.episode.season === null || item.episode.season === primary) &&
    first !== undefined &&
    numbering({ ...item, episode: { ...item.episode, episode: 1 } }) === first
      ? [{ ...item, special: leading[leading.length - 1] }]
      : [],
  )
  // The first leading special of each number, as a file labelled `S00E02` names it.
  const specialByNumber = new Map<number, EpisodeRef>()
  for (const ref of leading) if (!specialByNumber.has(ref.episode)) specialByNumber.set(ref.episode, ref)
  const labelled = episodeFiles.flatMap(item => {
    const special = item.episode.season === 0 ? specialByNumber.get(item.episode.episode) : undefined
    return special ? [{ ...item, special }] : []
  })
  const named = seriesFiles([...numberedZero, ...labelled], titles, item => episodeKey(item.special))
  const naming = new Map<EpisodeRef, number>()
  for (const item of named) naming.set(item.special, (naming.get(item.special) || 0) + 1)
  return new Map(named.flatMap(item => (naming.get(item.special) === 1 ? [[item.file, item.special] as const] : [])))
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
 * named like the season's `titles` keeps its files (`seriesFiles`), and of several files of it the episode takes one
 * (`oneFileEach`). A file of several episodes ("S01E14-E15") is placed on the first and also holds those after it.
 *
 * An anchor with leading episodes takes a release's file for each of its leading specials: the file labelled as that
 * special (`S00E02`), or for the one directly before the season, the file the release numbers 0 in the entry's own
 * numbering, where its 1 is the entry's first episode. A special two files name takes neither. Without leading
 * episodes, a file numbered 0 or labelled as a special is placed nowhere: it never takes a regular episode's place.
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
  // Read once: the leading specials are looked for among the same files, `S00` labels included.
  const episodeFiles = numberedEpisodes(files)
  const numbered = episodeFiles.filter(({ episode }) => episode.season !== 0)
  const target = new Set(anchor.episodes.map(episode => episodeKey({ season: anchor.season, episode })))
  const primary = primarySeason(numbered, anchor.season)
  // The episodes a file of several holds after its first: those that follow it among the series' regular episodes,
  // into the next season where an encode numbered through the series crosses a season's end.
  const following = (item: EpisodeFile, to: SonarrEpisode): SonarrEpisode[] => {
    const place = index.place.get(episodeKey(to))
    const further = (item.episode.last ?? item.episode.episode) - item.episode.episode
    return place === undefined || further <= 0 ? [] : index.regular.slice(place + 1, place + 1 + further)
  }
  const { ways, runsIntoListed } = numberings(index, anchor, numbered, primary, new Set(alsoListedFor))
  const tried = ways.map(({ numbering, byCoverageAlone }) => {
    const landed = numbered.flatMap(item => {
      const to = numbering(item)
      return to ? [{ ...item, to }] : []
    })
    // Where files of several series land on one episode, the season's own series keeps its files, and of those
    // each episode takes one.
    const placed = new Map(
      oneFileEach(
        seriesFiles(landed, titles, item => episodeKey(item.to)),
        item => episodeKey(item.to),
      ).map(item => [item.file, item.to] as const),
    )
    const also = new Map(
      landed.flatMap(item => (placed.has(item.file) ? [[item.file, following(item, item.to)] as const] : [])),
    )
    const distinct = (keep: (episode: SonarrEpisode) => boolean) =>
      new Set(
        [...placed]
          .flatMap(([file, to]) => [to, ...(also.get(file) || [])])
          .filter(keep)
          .map(episodeKey),
      ).size
    return {
      also,
      numbering,
      placed,
      score: [
        distinct(episode => target.has(episodeKey(episode))),
        byCoverageAlone ? 0 : distinct(() => true),
        byCoverageAlone ? 0 : distinct(episode => episode.season === anchor.season),
      ],
    }
  })
  const best = tried.reduce((chosen, numbering) => (outscores(numbering.score, chosen.score) ? numbering : chosen))
  const leading = leadingFiles(index, anchor, episodeFiles, numbered, primary, best.numbering, titles)
  const placed = files.map((file): PlacedFile => {
    const to = leading.get(file) ?? best.placed.get(file)
    const also = leading.has(file) ? [] : best.also.get(file) || []
    return {
      file,
      episode: to ? { season: to.season, episode: to.episode } : null,
      ...(also.length ? { also: also.map(episode => ({ season: episode.season, episode: episode.episode })) } : {}),
    }
  })
  const own = (item: PlacedFile) => heldEpisodes(item).some(episode => target.has(episodeKey(episode)))
  // A file whose episode cannot be read may be any episode of the entry.
  const whole = !placed.some(own) && holdsUnreadEpisodes(files)
  const taken = placed.flatMap(item => (own(item) || leading.has(item.file) ? [item.file] : []))
  // The fit is judged on the season the release is read in for the anchor, so a batch's other seasons never
  // exclude it here.
  const primaryFiles = numbered.filter(({ episode }) => episode.season === primary)
  const held = new Set(
    placed.flatMap(item =>
      heldEpisodes(item).flatMap(episode => (episode.season === anchor.season ? [episode.episode] : [])),
    ),
  )
  const misfit = episodeMisfit(
    index,
    anchor,
    seriesFiles(primaryFiles, titles),
    // A label that runs on into a season listing the release is the batch's own numbering, no misfit.
    primaryFiles.filter(item => !runsIntoListed(item)),
    best.placed,
    anilistEpisodes,
  )
  return {
    files: placed,
    taken: whole ? files : taken,
    whole,
    missing: anchor.episodes.filter(episode => !held.has(episode)),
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
  // A file of several episodes numbers each of them.
  const count = new Set(
    own.flatMap(({ episode }) =>
      Array.from(
        { length: Math.max(1, (episode.last ?? episode.episode) - episode.episode + 1) },
        (_, index) => episode.episode + index,
      ),
    ),
  ).size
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
