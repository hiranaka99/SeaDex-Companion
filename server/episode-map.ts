import { addToList, getOrCreate } from '../shared/maps.js'
import { boundedMemo } from '../shared/bounded-memo.js'
import {
  BRACKETED,
  CREDITLESS,
  PATH_SEPARATOR,
  VIDEO_FILE,
  commonlyNamed,
  episodeFromFilename,
  episodeNumbers,
  episodeTitle,
  letteredPiece,
  numberedBonus,
  separatesEpisode,
  type ParsedEpisode,
} from '../shared/releases.js'
import type { EpisodeMisfit } from '../shared/contracts.js'
import type { ListedFile } from '../shared/file-summaries.js'
import type { ReleaseCandidate, SonarrEpisode } from './types.js'

export interface EpisodeFile {
  file: ListedFile
  episode: Readonly<ParsedEpisode>
}

const EXTRAS_FOLDER = /^(?:extras?|specials?|bonus(?:es)?|nc(?:op|ed)?s?|menus?)$/i

const inExtrasFolder = (name: string): boolean =>
  name
    .split(PATH_SEPARATOR)
    .slice(0, -1)
    .some(folder => EXTRAS_FOLDER.test(folder.trim()))

export const episodeVideo = (name: string): boolean =>
  VIDEO_FILE.test(name) && !CREDITLESS.test(name) && !inExtrasFolder(name)

const holdsUnreadEpisodes = (files: ListedFile[]): boolean =>
  files.some(file => episodeVideo(file.name) && !episodeFromFilename(file.name))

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

const SEASON_FOLDER = /(?<![\p{L}\p{N}])(?:season[ ._]?|s)(\d{1,2})$/iu

function folderSeason(name: string): number | undefined {
  const folders = name.split(PATH_SEPARATOR).slice(0, -1)
  for (const folder of folders.reverse()) {
    const season = folder.replace(BRACKETED, ' ').trim().match(SEASON_FOLDER)?.[1]
    if (season !== undefined) return Number(season)
  }
  return undefined
}

function readSeasonFolders(files: EpisodeFile[]): EpisodeFile[] {
  const firstSeason = new Map<number, number>()
  let repeated = false
  const labelled = files.map(item => {
    if (item.episode.season !== null) return item
    const season = folderSeason(item.file.name)
    if (season === undefined) return item
    if (getOrCreate(firstSeason, item.episode.episode, () => season) !== season) repeated = true
    return { ...item, episode: { ...item.episode, season } }
  })
  return repeated ? labelled : files
}

function bonusNamedLike(name: string, titles: string[]): Readonly<ParsedEpisode> | null {
  const bonus = titles.length ? numberedBonus(name) : null
  const words = (title: string) => [...titleWords(title)].join(' ')
  return bonus && titles.some(title => words(title) === words(bonus.title)) ? bonus.episode : null
}

export function numberedEpisodes(files: ListedFile[], titles: string[] = []): EpisodeFile[] {
  const parsed = readSeasonFolders(
    files.flatMap(file => {
      if (inExtrasFolder(file.name)) return []
      const episode = episodeFromFilename(file.name) ?? bonusNamedLike(file.name, titles)
      return episode && Number.isInteger(episode.episode) ? [{ file, episode }] : []
    }),
  )
  const regular = parsed.filter(item => item.episode.season !== 0)
  const counted = commonlyNamed(regular.map(({ file, episode }) => ({ name: file.name, episode })))
  const episodeOf = new Map(regular.map((item, index) => [item, counted[index]]))
  return parsed.flatMap(item => {
    if (item.episode.season === 0) return [item]
    const episode = episodeOf.get(item)
    return episode ? [episode === item.episode ? item : { ...item, episode }] : []
  })
}

const WORD_SEPARATOR = /[^\p{L}\p{N}]+/u
const ORDINAL = /^(\d+)(?:st|nd|rd|th)$/
const TITLE_SPACING = /[\s._]+/g

export const ROMAN_NUMERALS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X']

export function titleWords(title: string): Set<string> {
  return new Set(
    title
      .normalize('NFKD')
      .toLowerCase()
      .split(WORD_SEPARATOR)
      .filter(Boolean)
      .map(word => word.replace(ORDINAL, '$1')),
  )
}

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five']
const ORDINAL_WORDS = ['first', 'second', 'third', 'fourth', 'fifth']

/** "II", "Two" and "Second" count as their number. A single letter can be a word of the title. */
function seriesWords(title: string): Set<string> {
  return new Set(
    [...titleWords(title)].map(word => {
      const numeral = word.length > 1 ? ROMAN_NUMERALS.indexOf(word.toUpperCase()) + 1 : 0
      return String(numeral || NUMBER_WORDS.indexOf(word) + 1 || ORDINAL_WORDS.indexOf(word) + 1 || word)
    }),
  )
}

function titleLikeness(left: Set<string>, right: Set<string>): number {
  if (left.size && [...left].join('') === [...right].join('')) return 1
  const shared = [...left].filter(word => right.has(word)).length
  return shared / (left.size + right.size - shared || 1)
}

const writtenTitle = (title: string): string => title.normalize('NFKD').toLowerCase().replace(TITLE_SPACING, ' ').trim()

const writtenSeries = boundedMemo(25_000, writtenTitle)

const fileSeries = (item: EpisodeFile): string =>
  writtenSeries(episodeTitle(item.file.name) ?? numberedBonus(item.file.name)?.title ?? '')

const mostAlike = (series: string, titles: Set<string>[]): number =>
  Math.max(0, ...titles.map(title => titleLikeness(seriesWords(series), title)))

interface OtherSeasons {
  otherTitles?: string[]
  /** Series whose files' own labels or numbers say they are this season's, whatever they are named. */
  thisSeason?: ReadonlySet<string>
}

export function seriesFiles<File extends EpisodeFile>(
  files: File[],
  titles: string[],
  episodeOf: (file: File) => number | string = item => item.episode.episode,
  { otherTitles = [], thisSeason }: OtherSeasons = {},
): File[] {
  const seriesOf = new Map(files.map(item => [item, fileSeries(item)]))
  const seriesByEpisode = new Map<number | string, Set<string>>()
  for (const [item, series] of seriesOf)
    seriesByEpisode.set(episodeOf(item), (seriesByEpisode.get(episodeOf(item)) || new Set()).add(series))
  if (![...seriesByEpisode.values()].some(series => series.size > 1)) return files
  const written = new Set(titles.map(writtenTitle))
  const words = titles.map(seriesWords)
  const othersWritten = new Set(otherTitles.map(writtenTitle))
  const otherWords = otherTitles.map(seriesWords)
  const isOthers = (series: string, likeness: number) =>
    !thisSeason?.has(series) &&
    (likeness < 1 ? mostAlike(series, otherWords) === 1 : !written.has(series) && othersWritten.has(series))
  const every = [...new Set(seriesOf.values())].map(series => ({
    series,
    likeness: mostAlike(series, words),
    exact: written.has(series),
  }))
  const unclaimed = every.filter(({ series, likeness }) => !isOthers(series, likeness))
  const ranked = unclaimed.length ? unclaimed : every
  const most = Math.max(...ranked.map(series => series.likeness))
  const alike = ranked.filter(series => series.likeness === most)
  const kept = new Set(
    (alike.some(series => series.exact) ? alike.filter(series => series.exact) : alike).map(found => found.series),
  )
  return files.filter(item => kept.has(seriesOf.get(item) ?? ''))
}

const FILE_VERSION = /\d(?:(?<=\d\d)[a-d])?[ ._]?v(\d{1,2})(?!\d)/i

const baseName = (name: string): string => name.split(PATH_SEPARATOR).pop() || ''

const fileVersion = (name: string): number => Number(baseName(name).match(FILE_VERSION)?.[1] ?? 1)

function preferredFile(left: string, right: string, versionOf: (name: string) => number): boolean {
  const newer = versionOf(left) - versionOf(right)
  if (newer) return newer > 0
  if (separatesEpisode(left) !== separatesEpisode(right)) return separatesEpisode(left)
  const [leftPiece, rightPiece] = [left, right].map(name => episodeFromFilename(name)?.piece)
  if (letteredPiece(leftPiece) && letteredPiece(rightPiece) && leftPiece !== rightPiece) return leftPiece > rightPiece
  return left.length < right.length || (left.length === right.length && left < right)
}

function preferredEach<File extends EpisodeFile>(
  files: File[],
  keyOf: (file: File) => string,
  versionOf: (name: string) => number,
): File[] {
  const chosen = new Map<string, File>()
  for (const item of files) {
    const key = keyOf(item)
    const held = chosen.get(key)
    if (!held || preferredFile(item.file.name, held.file.name, versionOf)) chosen.set(key, item)
  }
  return [...chosen.values()]
}

const CUT_LABEL =
  /(?<![a-z])(?:(?:[a-z'-]+ )*edition|(?:director'?s|extended|canon|theatrical) cut|extended|uncut|uncensored|unrated|(?:tv|bd|broadcast) ver(?:sion)?)(?![a-z])/gi
const CUT_VERSION = /(?<![a-z\d])v(\d{1,2})(?![a-z\d])/i

const cutWords = (name: string): string[] =>
  baseName(name).replaceAll('’', "'").replace(TITLE_SPACING, ' ').match(CUT_LABEL) ?? []

const cutLabel = (name: string): string => cutWords(name).join(' ').toLowerCase()

function letteredCut(name: string): string[] {
  const piece = episodeFromFilename(name)?.piece
  return letteredPiece(piece) ? [`cut ${piece.toUpperCase()}`] : []
}

export function cutNames(names: string[]): string[] {
  const words = names.map(name => [...letteredCut(name), ...cutWords(name)])
  const shared = new Set(words[0].filter(word => words.every(each => each.includes(word))))
  return words.map(each => {
    const own = each.filter(word => !shared.has(word)).join(' ')
    return own ? own[0].toUpperCase() + own.slice(1) : 'Standard'
  })
}

const cutVersion = (name: string): number =>
  Math.max(fileVersion(name), Number(baseName(name).match(CUT_VERSION)?.[1] ?? 1))

const besideVersion = (name: string): string =>
  baseName(name).replace(BRACKETED, ' ').replace(CUT_VERSION, ' ').replace(TITLE_SPACING, ' ')

const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length

const FULL_LENGTH = 0.75
const SAME_LENGTH = 0.98

/**
 * Whether "09a" and "09b" are two cuts of episode 9 rather than its two halves: each about as large as a whole episode of
 * the release, and nearly as large as the other.
 */
function lettersNameCuts(files: EpisodeFile[]): boolean {
  const lettered = files.filter(({ episode }) => letteredPiece(episode.piece))
  if (!lettered.length) return false
  const sizes = new Map<string, number[]>()
  const keyOf = (item: EpisodeFile) => `${episodeKey(item.episode)}\0${fileSeries(item)}`
  for (const item of preferredEach(lettered, each => `${keyOf(each)}\0${each.episode.piece}`, fileVersion))
    addToList(sizes, keyOf(item), item.file.length)
  const several = [...sizes.values()].filter(lengths => lengths.length > 1)
  const series = new Set(lettered.map(fileSeries))
  const whole = files.filter(item => !item.episode.piece && series.has(fileSeries(item))).map(item => item.file.length)
  return (
    several.length > 0 &&
    whole.length > 0 &&
    several.every(lengths => Math.min(...lengths) > 0 && Math.min(...lengths) >= Math.max(...lengths) * SAME_LENGTH) &&
    Math.min(...several.flat()) >= mean(whole) * FULL_LENGTH
  )
}

/** The split episode each file is a piece of. A "Part 1" without a second one is only an episode's title. */
function splitEpisodes<File extends EpisodeFile>(
  files: File[],
  keyOf: (file: File) => string,
  cutsByLetter: boolean,
): Map<File, string> {
  const piecesOf = new Map<string, Set<string>>()
  const split = new Map<File, string>()
  for (const item of files) {
    const { piece } = item.episode
    const lettered = letteredPiece(piece)
    if (piece === undefined || (lettered && cutsByLetter)) continue
    const key = `${keyOf(item)}\0${cutLabel(item.file.name)}\0${lettered}`
    split.set(item, key)
    getOrCreate(piecesOf, key, () => new Set()).add(piece)
  }
  return new Map([...split].filter(([, key]) => piecesOf.get(key)!.size > 1))
}

const seriesEpisode =
  <File extends EpisodeFile>(episodeOf: (file: File) => string) =>
  (item: File): string =>
    `${episodeOf(item)}\0${fileSeries(item)}`

function fileOfEach<File extends EpisodeFile>(
  files: File[],
  episodeOf: (file: File) => string,
  cutsByLetter: boolean,
): File[] {
  const keyOf = seriesEpisode(episodeOf)
  const keys = new Map(files.map(item => [item, keyOf(item)]))
  if (new Set(keys.values()).size === files.length) return files
  const contentOf = (item: File) =>
    [keys.get(item), cutLabel(item.file.name), item.episode.piece ?? '', besideVersion(item.file.name)].join('\0')
  const latest = preferredEach(files, contentOf, cutVersion)
  const latestByContent = new Map(latest.map(item => [contentOf(item), item]))
  const latestOf = (item: File) => latestByContent.get(contentOf(item))!
  const split = splitEpisodes(latest, keyOf, cutsByLetter)
  const isPiece = (item: File) => split.has(item) || letteredPiece(item.episode.piece)
  const whole = latest.filter(item => !isPiece(item))
  const heldWhole = (item: File) =>
    whole.some(
      other =>
        keys.get(other) === keys.get(item) &&
        (!split.has(item) || cutLabel(other.file.name) === cutLabel(item.file.name)),
    )
  // Every version competes, as a newer one's longer name can lose to an extended cut that the first one beats.
  const candidates = files.filter(item => !isPiece(latestOf(item)) || !heldWhole(latestOf(item)))
  const chosen = preferredEach(candidates, item => keys.get(item)!, fileVersion).map(latestOf)
  const chosenSplits = new Set(chosen.flatMap(item => split.get(item) ?? []))
  const pieces = preferredEach(
    latest.filter(item => chosenSplits.has(split.get(item) ?? '')),
    item => `${split.get(item)}\0${item.episode.piece}`,
    fileVersion,
  )
  const kept = new Set([...chosen, ...pieces])
  return files.filter(item => kept.has(item))
}

/** Sonarr keeps one file per episode and imports the largest first, so holding a smaller piece is holding only a part. */
export function smallerPieces(
  placed: { file: ListedFile; episodes: number[]; piece?: true }[] = [],
): ReadonlySet<ListedFile> {
  const pieces = new Map<number, ListedFile[]>()
  for (const { file, episodes, piece } of placed)
    if (piece || episodeFromFilename(file.name)?.piece) for (const episode of episodes) addToList(pieces, episode, file)
  return new Set(
    [...pieces.values()].flatMap(files => [...files].sort((left, right) => right.length - left.length).slice(1)),
  )
}

function otherCuts<File extends EpisodeFile>(
  files: File[],
  taken: ReadonlyMap<ListedFile, unknown>,
  episodeOf: (file: File) => string,
  cutsByLetter: boolean,
): File[] {
  if (files.length === taken.size) return []
  const letterOf = ({ episode: { piece } }: File) => (cutsByLetter && letteredPiece(piece) ? piece : '')
  const cutOf = (item: File) => `${episodeOf(item)}\0${cutLabel(item.file.name)}\0${letterOf(item)}`
  const takenCuts = new Set(files.flatMap(item => (taken.has(item.file) ? [cutOf(item)] : [])))
  const split = splitEpisodes(files, seriesEpisode(episodeOf), cutsByLetter)
  return preferredEach(
    files.filter(item => !takenCuts.has(cutOf(item)) && !split.has(item)),
    cutOf,
    cutVersion,
  )
}

export interface EpisodeRef {
  season: number
  episode: number
}

export interface EpisodeAnchor {
  season: number
  episodes: number[]
  entryStart?: number
  leading?: EpisodeRef[]
}

export interface PartSeries {
  titles: string[]
  episodes: number[]
}

export interface ListingSeason {
  season: number
  titles?: string[]
}

/** The files of this release that another upload holds alone, exactly as many as a part has episodes. */
export interface PartUpload {
  files: ReadonlySet<string>
  episodes: number[]
}

export interface EpisodeMapInput {
  files: ListedFile[]
  episodes: SonarrEpisode[]
  anchor: EpisodeAnchor
  titles?: string[]
  partSeries?: PartSeries[]
  uploads?: PartUpload[]
  alsoListedFor?: ListingSeason[]
  /** 0 when AniList gives no count, as while the entry airs. */
  anilistEpisodes?: number
  episodeOrder?: string
}

export interface PlacedFile {
  file: ListedFile
  episode: EpisodeRef | null
  also?: EpisodeRef[]
  piece?: true
}

export const heldEpisodes = (placed: PlacedFile): EpisodeRef[] =>
  placed.episode ? [placed.episode, ...(placed.also || [])] : []

export interface EpisodeMap {
  files: PlacedFile[]
  taken: ListedFile[]
  whole: boolean
  missing: number[]
  alternateCuts: PlacedFile[]
  misfit?: EpisodeMisfit
}

export const episodeKey = (episode: { season: number | null; episode: number }) =>
  `${episode.season}:${episode.episode}`

export const listedFiles = (release: Pick<ReleaseCandidate, 'source_files' | 'torrent_files'>): ListedFile[] =>
  release.source_files?.length ? release.source_files : release.torrent_files?.flatMap(torrent => torrent.files) || []

export interface LabelledEpisode {
  season: number | null
  episode: number
}

export function labelledEpisodes(release: Pick<ReleaseCandidate, 'source_files' | 'torrent_files'>): LabelledEpisode[] {
  const episodes = new Map<string, LabelledEpisode>()
  for (const { episode } of numberedEpisodes(listedFiles(release)))
    for (const number of episodeNumbers(episode)) {
      const held = { season: episode.season, episode: number }
      episodes.set(episodeKey(held), held)
    }
  return [...episodes.values()].sort(byLabelledEpisode)
}

export const byLabelledEpisode = (left: LabelledEpisode, right: LabelledEpisode): number =>
  (left.season ?? -1) - (right.season ?? -1) || left.episode - right.episode

export const regularEpisodes = (episodes: SonarrEpisode[]): SonarrEpisode[] =>
  episodes
    .filter(episode => episode.season > 0 && episode.episode > 0)
    .sort((left, right) => left.season - right.season || left.episode - right.episode)

interface EpisodeIndex {
  regular: SonarrEpisode[]
  seasonEnd: Map<number, number>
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

type Numbering = (file: EpisodeFile) => SonarrEpisode | null

interface NumberingWay {
  numbering: Numbering
  byCoverageAlone?: boolean
  episodeOf?: (file: EpisodeFile) => Readonly<ParsedEpisode>
}

/** A special that Sonarr numbers 13 and the release files as "12.5" is not in the release's count. */
function leavesSpecialsOut(files: ListedFile[], episodes: SonarrEpisode[], regular: SonarrEpisode[]): boolean {
  const places = new Set(
    episodes.flatMap(({ season, absolute }) =>
      season === 0 && absolute !== undefined
        ? [regular.filter(episode => (episode.absolute ?? Infinity) < absolute).length + 0.5]
        : [],
    ),
  )
  return (
    places.size > 0 &&
    files.some(({ name }) => {
      const episode = episodeVideo(name) ? episodeFromFilename(name) : null
      return episode?.season === null && places.has(episode.episode)
    })
  )
}

interface FileRun {
  files: EpisodeFile[]
  start: number
}

const mostFiles = (groups: Map<string, EpisodeFile[]>): EpisodeFile[] =>
  [...groups.values()].reduce((most, files) => (files.length > most.length ? files : most))

function bySeries(files: EpisodeFile[]): Map<string, EpisodeFile[]> {
  const groups = new Map<string, EpisodeFile[]>()
  for (const item of files) addToList(groups, fileSeries(item), item)
  return groups
}

function countFromOne(files: EpisodeFile[]): number | null {
  const numbers = new Set(files.flatMap(({ episode }) => episodeNumbers(episode)))
  return Math.min(...numbers) === 1 && Math.max(...numbers) === numbers.size ? numbers.size : null
}

/**
 * The stretches a release cuts the season into, each numbered from 1: by season label, from the anchor's season on, or
 * by the series named like each part. Null unless they hold exactly the season's episodes, as anything else numbered
 * from 1 is other content.
 */
function seasonRuns(
  index: EpisodeIndex,
  anchor: EpisodeAnchor,
  numbered: EpisodeFile[],
  partSeries: PartSeries[],
  otherTitles: string[],
  listed: Set<number>,
): FileRun[] | null {
  const seasonStart = index.place.get(episodeKey({ season: anchor.season, episode: 1 }))
  if (anchor.entryStart !== undefined || seasonStart === undefined) return null
  const end = index.seasonEnd.get(anchor.season)! + 1
  const byLabel = new Map<number, EpisodeFile[]>()
  for (const item of numbered) addToList(byLabel, item.episode.season ?? 1, item)
  return byLabel.size > 1
    ? labelRuns(byLabel, anchor.season, seasonStart, end, listed)
    : seriesRuns(bySeries(numbered), partSeries, otherTitles, seasonStart, end)
}

function labelRuns(
  byLabel: Map<number, EpisodeFile[]>,
  season: number,
  seasonStart: number,
  end: number,
  listed: Set<number>,
): FileRun[] | null {
  if (Math.min(...byLabel.keys()) !== season) return null
  const runs: FileRun[] = []
  let start = seasonStart
  for (let label = season; start < end; label++) {
    const labelled = byLabel.get(label)
    if (!labelled || listed.has(label)) return null
    const files = mostFiles(bySeries(labelled))
    const count = countFromOne(files)
    if (count === null) return null
    runs.push({ files, start })
    start += count
  }
  return start === end ? runs : null
}

function seriesRuns(
  every: Map<string, EpisodeFile[]>,
  partSeries: PartSeries[],
  otherTitles: string[],
  seasonStart: number,
  end: number,
): FileRun[] | null {
  const episodes = partSeries.reduce((sum, part) => sum + part.episodes.length, 0)
  const words = partSeries.map(part => part.titles.map(seriesWords))
  const otherWords = otherTitles.map(seriesWords)
  const series = new Map(
    [...every].filter(
      ([name]) => mostAlike(name, otherWords) <= Math.max(0, ...words.map(own => mostAlike(name, own))),
    ),
  )
  if (series.size < 2 || series.size !== partSeries.length || seasonStart + episodes !== end) return null
  const runs = new Map<number, FileRun>()
  for (const [name, files] of series) {
    const likeness = words.map(titles => mostAlike(name, titles))
    const part = likeness.indexOf(Math.max(...likeness))
    if (!likeness[part] || runs.has(part) || countFromOne(files) !== partSeries[part].episodes.length) return null
    const before = partSeries.slice(0, part).reduce((sum, { episodes: own }) => sum + own.length, 0)
    runs.set(part, { files, start: seasonStart + before })
  }
  return [...runs.values()]
}

interface Numberings {
  ways: NumberingWay[]
  runsIntoListed: (file: EpisodeFile) => boolean
}

interface NumberingEvidence {
  partSeries: PartSeries[]
  otherTitles: string[]
  unknownCount: boolean
  countsPastSpecials: boolean
}

/**
 * The ways a release can number its episodes, in the order they win a tie: as Sonarr numbers them (a season label, or
 * an absolute number); by absolute numbers behind a season label, where they lie in that season; counted through the
 * regular episodes, as TVDB numbers some specials among the absolute ones; from the first episode of the entry's season
 * or of the entry; from the first episode of the anchor; each stretch of the season from 1; on from the season before,
 * or from the first of the `listed` seasons right before the anchor's.
 * Numbers run past a season's end only into `listed` seasons, the evidence of a multi-season batch.
 */
function numberings(
  index: EpisodeIndex,
  anchor: EpisodeAnchor,
  numbered: EpisodeFile[],
  primary: number | null,
  listed: Set<number>,
  { partSeries, otherTitles, unknownCount, countsPastSpecials }: NumberingEvidence,
): Numberings {
  const known = (season: number) => season === anchor.season || listed.has(season)
  const exact: Numbering = ({ episode }) => {
    if (episode.season === null) return index.byAbsolute.get(episode.episode) ?? null
    const place = index.place.get(episodeKey({ season: episode.season, episode: episode.episode }))
    return place === undefined ? null : index.regular[place]
  }
  const pastEnd: Numbering = ({ episode }) => {
    if (episode.season === null) return null
    const start = index.place.get(episodeKey({ season: episode.season, episode: 1 }))
    const end = index.seasonEnd.get(episode.season)
    if (start === undefined || end === undefined || start + episode.episode - 1 <= end) return null
    return index.regular[start + episode.episode - 1] ?? null
  }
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
  const absoluteUnderLabel: Numbering = ({ episode }) => {
    if (episode.season === null) return null
    const to = index.byAbsolute.get(episode.episode)
    return to && (to.season === episode.season || listed.has(to.season)) ? to : null
  }
  const labelSeasons = new Set(numbered.map(({ episode }) => episode.season))
  const countsSeasonBefore = (item: EpisodeFile) => {
    const to = absoluteUnderLabel(item)
    return to !== null && !labelSeasons.has(to.season)
  }
  // Beside labels that do name episodes of their season, a number past its end may count a special or belong to the next
  // season, unless the release counts from 1 and all those labels fall in listed seasons before that it does not label.
  const labelsAbsolutely =
    !runsOn &&
    numbered.some(item => {
      const { season } = item.episode
      if (season === null || exact(item) || absoluteUnderLabel(item)?.season !== season) return false
      const beside = numbered.filter(other => other.episode.season === season)
      const naming = beside.filter(exact)
      return !naming.length || (naming.some(other => other.episode.episode === 1) && naming.every(countsSeasonBefore))
    })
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
  const throughSeries: Numbering = ({ episode }) =>
    episode.season === null && episode.episode >= 1 ? (index.regular[episode.episode - 1] ?? null) : null
  const countsSpecials = index.regular.some((episode, place) => episode.absolute !== place + 1)
  const { entryStart, partStart } = starts(index, anchor)
  const labelled = numbered.filter(({ episode }) => episode.season !== null && episode.season === primary)
  const labelsSplitSeasons =
    anchor.entryStart !== undefined &&
    labelled.length > 0 &&
    labelled.every(item => {
      const to = exact(item)
      return to !== null && known(to.season) && index.place.get(episodeKey(to))! >= anchor.entryStart! - 1
    })
  // While an entry airs, nothing says it is split over several seasons, so its later seasons' uploads are told by label.
  const labelsLaterSeason = unknownCount && primary !== null && primary > anchor.season && index.seasonEnd.has(primary)
  const runs = seasonRuns(index, anchor, numbered, partSeries, otherTitles, listed)
  const runStart = new Map(runs?.flatMap(run => run.files.map(item => [item.file, run.start] as const)))
  const inRuns: Numbering = ({ file, episode }) =>
    index.regular[(runStart.get(file) ?? NaN) + episode.episode - 1] ?? null
  let firstSeason = anchor.season - 1
  while (listed.has(firstSeason) && listed.has(firstSeason - 1)) firstSeason--
  const before = index.place.get(episodeKey({ season: firstSeason, episode: 1 }))
  const onFromBefore: Numbering = ({ episode }) => {
    if (episode.season !== null || episode.episode < 1 || before === undefined) return null
    const to = index.regular[before + episode.episode - 1]
    return to && known(to.season) ? to : null
  }
  const batchWithBefore = anchor.entryStart === undefined && listed.has(anchor.season - 1)
  const counted = numbered.filter(({ episode }) => episode.season === null && episode.episode > 0)
  const pastBatch = new Set(counted.filter(item => !onFromBefore(item)).map(({ episode }) => episode.episode))
  const batchFromOne = pastBatch.size <= 1 && counted.some(({ episode }) => episode.episode === 1)
  const countsFromBefore =
    anchor.entryStart === undefined &&
    (batchWithBefore ? batchFromOne : fillsAnchor(numbered, onFromBefore, anchor, listed))
  const seasonLength = index.regular.filter(({ season }) => season === anchor.season).length
  const runsThroughBefore =
    batchWithBefore &&
    bySeries(numbered).size === 1 &&
    numbered.some(
      item =>
        item.episode.episode > seasonLength &&
        [sonarr(item), onFromBefore(item)].some(to => to?.season === anchor.season),
    )
  const ways: NumberingWay[] = [
    ...(countsPastSpecials ? [{ numbering: throughSeries }] : []),
    { numbering: sonarr },
    ...(labelsAbsolutely ? [{ numbering: absoluteUnderLabel }] : []),
    ...(countsSpecials && !countsPastSpecials ? [{ numbering: throughSeries, byCoverageAlone: true }] : []),
    // Counted from the entry's start, an upload of a later split season would read as the entry's first episodes.
    ...(entryStart === undefined || labelsSplitSeasons || labelsLaterSeason || runsThroughBefore
      ? []
      : [{ numbering: countedFrom(entryStart) }]),
    // A split season's share is no part with an upload of its own: a count from its start would read the start of a
    // whole-series encode as its episodes.
    ...(partStart === undefined ||
    partStart === entryStart ||
    anchor.entryStart !== undefined ||
    labelsLaterSeason ||
    runsThroughBefore
      ? []
      : [{ numbering: countedFrom(partStart) }]),
    ...(runs ? [{ numbering: inRuns, byCoverageAlone: true }] : []),
    ...(countsFromBefore ? [{ numbering: onFromBefore }] : []),
  ]
  return {
    ways,
    runsIntoListed: item => {
      const to = exact(item) ? null : pastEnd(item)
      return to !== null && to.season !== anchor.season && known(to.season)
    },
  }
}

function fillsAnchor(
  numbered: EpisodeFile[],
  numbering: Numbering,
  anchor: EpisodeAnchor,
  listed: Set<number>,
): boolean {
  const own = new Set(anchor.episodes)
  const filled = new Set<number>()
  for (const item of numbered) {
    const to = numbering(item)
    if (to && listed.has(to.season)) continue
    if (to?.season !== anchor.season || !own.has(to.episode)) return false
    for (const number of episodeNumbers(item.episode)) filled.add(to.episode + number - item.episode.episode)
  }
  return own.size > 0 && filled.size === own.size
}

function starts(index: EpisodeIndex, anchor: EpisodeAnchor) {
  const seasonStart = index.place.get(episodeKey({ season: anchor.season, episode: 1 }))
  return {
    entryStart: anchor.entryStart === undefined ? seasonStart : anchor.entryStart - 1,
    partStart: index.place.get(episodeKey({ season: anchor.season, episode: anchor.episodes[0] })),
  }
}

type OwnSeries = <File extends EpisodeFile>(
  files: File[],
  thisSeason: ReadonlySet<string>,
  episodeOf?: (file: File) => number | string,
) => File[]

function leadingFiles(
  index: EpisodeIndex,
  anchor: EpisodeAnchor,
  episodeFiles: EpisodeFile[],
  numbered: EpisodeFile[],
  primary: number | null,
  { numbering, thisSeason }: { numbering: Numbering; thisSeason: ReadonlySet<string> },
  ownSeries: OwnSeries,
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
  const specialByNumber = new Map<number, EpisodeRef>()
  for (const ref of leading) if (!specialByNumber.has(ref.episode)) specialByNumber.set(ref.episode, ref)
  const labelled = episodeFiles.flatMap(item => {
    const special = item.episode.season === 0 ? specialByNumber.get(item.episode.episode) : undefined
    return special ? [{ ...item, special }] : []
  })
  const named = ownSeries([...numberedZero, ...labelled], thisSeason, item => episodeKey(item.special))
  const naming = new Map<EpisodeRef, number>()
  for (const item of named) naming.set(item.special, (naming.get(item.special) || 0) + 1)
  return new Map(named.flatMap(item => (naming.get(item.special) === 1 ? [[item.file, item.special] as const] : [])))
}

function primarySeason(
  numbered: EpisodeFile[],
  { season, entryStart }: EpisodeAnchor,
  alsoListedFor: ListingSeason[],
): { primary: number | null; ownLabel?: number } {
  const frequency = new Map<number, number>()
  for (const { episode } of numbered)
    if (episode.season !== null) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  if (frequency.has(season)) return { primary: season, ownLabel: season }
  const labels = [...frequency.keys()].sort((left, right) => left - right)
  const unlabelled = bySeries(numbered.filter(({ episode }) => episode.season === null))
  const namedAlone = ({ titles = [] }: ListingSeason) =>
    [...unlabelled.keys()].some(series => mostAlike(series, titles.map(seriesWords)) === 1)
  const labelledFor = alsoListedFor.filter(other => !namedAlone(other)).map(other => other.season)
  const seasons = [...new Set([season, ...labelledFor])].sort((left, right) => left - right)
  if (entryStart === undefined && labels.length === seasons.length) {
    const ownLabel = labels[seasons.indexOf(season)]
    return { primary: ownLabel, ownLabel }
  }
  return { primary: [...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null }
}

type Regrouped = ReadonlyMap<ListedFile, EpisodeFile & { to: SonarrEpisode }>

const EPISODE_LENGTHS = { least: 0.75, most: 1.5 }

const lastsAnEpisode = ({ file }: EpisodeFile, whole: EpisodeFile[]): boolean => {
  const usual = mean(whole.map(item => item.file.length))
  return file.length >= usual * EPISODE_LENGTHS.least && file.length <= usual * EPISODE_LENGTHS.most
}

function seasonAlone(index: EpisodeIndex, anchor: EpisodeAnchor, own: EpisodeFile[]): SonarrEpisode[] | null {
  const season = index.regular.filter(episode => episode.season === anchor.season)
  return anchor.entryStart === undefined &&
    !anchor.leading?.length &&
    season.length === anchor.episodes.length &&
    bySeries(own).size === 1 &&
    own.every(({ file, episode }) => file.length > 0 && !episode.piece)
    ? season
    : null
}

/**
 * The files of a release that has one for every part the season's titles count ("Parts 1 & 2", then "Part 1"), each with
 * the episode it belongs to. Null unless every title counts its parts and the files of an episode of several are each
 * about as long as the others, as a release with a file more can also hold the episode whole beside an extra.
 */
function filesByTitleParts(season: SonarrEpisode[], own: EpisodeFile[], uploads: PartUpload[]): Regrouped | null {
  const parts = season.flatMap(to => Array.from({ length: to.title_parts ?? 0 }, (_, part) => ({ to, part })))
  if (
    uploads.length ||
    !season.every(episode => episode.title_parts) ||
    parts.length === season.length ||
    parts.length !== own.length ||
    countFromOne(own) !== own.length ||
    own.some(({ episode }) => episode.last)
  )
    return null
  const inOrder = own
    .toSorted((left, right) => left.episode.episode - right.episode.episode)
    .map((item, at) => ({ ...item, ...parts[at] }))
  const pieces = inOrder.filter(({ to }) => to.title_parts! > 1)
  const whole = inOrder.filter(({ to }) => to.title_parts === 1)
  if (!whole.length || !pieces.every(item => lastsAnEpisode(item, whole))) return null
  return new Map([
    ...whole.map(item => [item.file, item] as const),
    ...pieces.map(
      item => [item.file, { ...item, episode: { ...item.episode, piece: String(item.part + 1) } }] as const,
    ),
  ])
}

/**
 * The files of a release that gives one episode two of its numbers ("10+11", then the finale as 12 of a season of 11),
 * each with the episode it is. Null unless the files then are exactly the season and the joined one is about as long as
 * the others. Where the release also holds "10" or "11", it could hold the season in those, so another upload of just
 * the season's files has to leave them out.
 */
function filesByJoinedNumbers(
  season: SonarrEpisode[],
  own: EpisodeFile[],
  uploads: PartUpload[],
  listedElsewhere: boolean,
): Regrouped | null {
  const joined = own.filter(({ episode }) => episode.last)
  const besideJoined = ({ episode }: EpisodeFile) =>
    !episode.last && joined.some(other => episodeNumbers(other.episode).includes(episode.episode))
  const files = own.filter(item => !besideJoined(item))
  const whole = files.filter(({ episode }) => !episode.last)
  if (
    !joined.length ||
    !whole.length ||
    files.length !== season.length ||
    countFromOne(files) !== files.flatMap(({ episode }) => episodeNumbers(episode)).length ||
    !joined.every(item => lastsAnEpisode(item, whole)) ||
    uploads.some(upload => !files.every(({ file }) => upload.files.has(file.name))) ||
    (!uploads.length && (listedElsewhere || files.length < own.length))
  )
    return null
  const inOrder = files.toSorted((left, right) => left.episode.episode - right.episode.episode)
  return new Map(
    inOrder.map(({ file, episode }, at) => [
      file,
      { file, episode: { ...episode, last: episode.episode }, to: season[at] },
    ]),
  )
}

const outscores = (left: number[], right: number[]): boolean =>
  (left.map((value, at) => value - right[at]).find(Boolean) ?? 0) > 0

/**
 * A release numbers its episodes one way throughout: the way that covers most of the anchor's episodes, then puts most
 * files of the parts' own uploads on their part, then places most files, then most in the anchor's own season, then
 * fewest in seasons that do not list the release. Ties go to the first in `numberings`.
 */
export function mapEpisodes({
  files,
  episodes,
  anchor,
  titles = [],
  partSeries = [],
  uploads = [],
  alsoListedFor = [],
  anilistEpisodes,
  episodeOrder,
}: EpisodeMapInput): EpisodeMap {
  const index = episodeIndex(episodes)
  const episodeFiles = numberedEpisodes(files, titles)
  const numbered = episodeFiles.filter(({ episode }) => episode.season !== 0)
  const target = new Set(anchor.episodes.map(episode => episodeKey({ season: anchor.season, episode })))
  const listed = new Set(alsoListedFor.map(other => other.season))
  const otherTitles = alsoListedFor.flatMap(other => other.titles ?? [])
  const { primary, ownLabel } = primarySeason(numbered, anchor, alsoListedFor)
  const ownSeries: OwnSeries = (from, thisSeason, episodeOf) =>
    seriesFiles(from, titles, episodeOf, { otherTitles, thisSeason })
  const labelledOwn = numbered.filter(({ episode }) => episode.season !== null && episode.season === ownLabel)
  // An unlabelled number equal to its place in the season says nothing, as every series counted from 1 has it.
  const saysThisSeason = ({ episode, to }: EpisodeFile & { to: SonarrEpisode }): boolean =>
    target.has(episodeKey(to)) &&
    (episode.episode > to.episode || (episode.season !== null && !listed.has(episode.season)))
  const following = (item: EpisodeFile, to: SonarrEpisode): SonarrEpisode[] => {
    const place = index.place.get(episodeKey(to))
    const further = (item.episode.last ?? item.episode.episode) - item.episode.episode
    return place === undefined || further <= 0 ? [] : index.regular.slice(place + 1, place + 1 + further)
  }
  const { ways, runsIntoListed } = numberings(index, anchor, numbered, primary, listed, {
    partSeries,
    otherTitles,
    unknownCount: anilistEpisodes === 0,
    countsPastSpecials: leavesSpecialsOut(files, episodes, index.regular),
  })
  const cutsByLetter = lettersNameCuts(numbered)
  const readBy = ({ numbering, byCoverageAlone, episodeOf }: NumberingWay) => {
    const landed = numbered.flatMap(item => {
      const to = numbering(item)
      return to ? [{ file: item.file, episode: episodeOf?.(item) ?? item.episode, to }] : []
    })
    const thisSeason = new Set([...labelledOwn, ...landed.filter(saysThisSeason)].map(fileSeries))
    const inSeries = ownSeries(landed, thisSeason, item => episodeKey(item.to))
    const placed = new Map(
      fileOfEach(inSeries, item => episodeKey(item.to), cutsByLetter).map(item => [item.file, item.to] as const),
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
    const ownOfUpload = ({ files: held, episodes: own }: PartUpload) =>
      [...placed].filter(([file, to]) => held.has(file.name) && to.season === anchor.season && own.includes(to.episode))
    return {
      also,
      inSeries,
      numbering,
      placed,
      thisSeason,
      score: [
        distinct(episode => target.has(episodeKey(episode))),
        uploads.flatMap(ownOfUpload).length,
        byCoverageAlone ? 0 : distinct(() => true),
        -distinct(episode => episode.season !== anchor.season && !listed.has(episode.season)),
      ],
    }
  }
  const counted = ways
    .map(readBy)
    .reduce((chosen, numbering) => (outscores(numbering.score, chosen.score) ? numbering : chosen))
  const primaryFiles = numbered.filter(({ episode }) => episode.season === primary)
  const own = ownSeries(primaryFiles, counted.thisSeason)
  const season = seasonAlone(index, anchor, own)
  const firstJoined = Math.min(...own.flatMap(({ episode }) => (episode.last ? episode.episode : [])))
  const countsSeason =
    season !== null &&
    own.every(({ file, episode }) => {
      if (episode.episode > Math.min(firstJoined, season.length)) return true
      const to = counted.placed.get(file)
      return to ? to === season[episode.episode - 1] : episode.episode === firstJoined
    })
  const regrouped = countsSeason
    ? (filesByTitleParts(season, own, uploads) ?? filesByJoinedNumbers(season, own, uploads, listed.size > 0))
    : null
  const best = regrouped
    ? readBy({
        numbering: ({ file }) => regrouped.get(file)?.to ?? null,
        episodeOf: ({ file, episode }) => regrouped.get(file)?.episode ?? episode,
      })
    : counted
  const leading = leadingFiles(index, anchor, episodeFiles, numbered, primary, best, ownSeries)
  const placed = files.map((file): PlacedFile => {
    const to = leading.get(file) ?? best.placed.get(file)
    const also = leading.has(file) ? [] : best.also.get(file) || []
    return {
      file,
      episode: to ? { season: to.season, episode: to.episode } : null,
      ...(also.length ? { also: also.map(episode => ({ season: episode.season, episode: episode.episode })) } : {}),
      ...(regrouped?.get(file)?.episode.piece ? { piece: true } : {}),
    }
  })
  const onTarget = (item: PlacedFile) => heldEpisodes(item).some(episode => target.has(episodeKey(episode)))
  const whole = !placed.some(onTarget) && holdsUnreadEpisodes(files)
  const taken = placed.flatMap(item => (onTarget(item) || leading.has(item.file) ? [item.file] : []))
  const held = new Set(
    placed.flatMap(item =>
      heldEpisodes(item).flatMap(episode => (episode.season === anchor.season ? [episode.episode] : [])),
    ),
  )
  const ofOtherSeason =
    primary !== null && primary !== anchor.season && placed.some(item => item.episode) && !placed.some(onTarget)
  const misfit = ofOtherSeason
    ? undefined
    : episodeMisfit(
        index,
        anchor,
        ownSeries(primaryFiles, best.thisSeason),
        primaryFiles.filter(item => !runsIntoListed(item)),
        best.placed,
        anilistEpisodes,
      )
  return {
    files: placed,
    taken: whole ? files : taken,
    whole,
    missing: anchor.episodes.filter(episode => !held.has(episode)),
    alternateCuts: otherCuts(best.inSeries, best.placed, item => episodeKey(item.to), cutsByLetter).map(item => ({
      file: item.file,
      episode: { season: item.to.season, episode: item.to.episode },
      also: following(item, item.to).map(({ season, episode }) => ({ season, episode })),
    })),
    ...(misfit ? { misfit: { ...misfit, ...(episodeOrder ? { episode_order: episodeOrder } : {}) } } : {}),
  }
}

const FIT_ALLOWANCE = 2

/**
 * The release misfits when it labels more than `FIT_ALLOWANCE` episodes beyond those the season holds, or any beyond
 * several seasons its labels run through, or when it numbers exactly AniList's count from the start, without a gap and
 * well short of the season's, so each file combines episodes. An unlabelled number never misfits the first way. It also
 * misfits when it labels as many episodes as the anchor holds, from past the anchor's first to past the season's end, as
 * it then counts specials Sonarr does not.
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
  const numbers = [...new Set(own.flatMap(({ episode }) => episodeNumbers(episode)))]
  const count = numbers.length
  const start = anchor.entryStart === undefined ? undefined : anchor.entryStart - 1
  const seriesEpisodes = index.regular.filter(
    (episode, place) =>
      episode.season === anchor.season || (start !== undefined && place >= start && episode.season < anchor.season),
  ).length
  const highest = Math.max(0, ...numbers)
  const placesTaken = own.flatMap(({ file }) => {
    const to = placed.get(file)
    return to ? [index.place.get(episodeKey(to))!] : []
  })
  const anchorStart = index.place.get(episodeKey({ season: anchor.season, episode: anchor.episodes[0] })) ?? 0
  const fromStart = placesTaken.length ? Math.min(...placesTaken) <= anchorStart : highest <= count
  const combined =
    count > 0 &&
    count === anilistEpisodes &&
    fromStart &&
    highest - Math.min(...numbers) < count &&
    count < Math.min(anchor.episodes.length, seriesEpisodes) - FIT_ALLOWANCE
  const labelledSeasons = new Set(
    own.flatMap(({ file, episode }) => (episode.season === null ? [] : (placed.get(file)?.season ?? []))),
  )
  const overrunsBatch = beyond.size > 0 && labelledSeasons.size > 1
  if (combined) return { release_episodes: count, series_episodes: seriesEpisodes }
  const shifted = beyond.size > 0 && count === anchor.episodes.length && Math.min(...numbers) > anchor.episodes[0]
  return beyond.size > FIT_ALLOWANCE || overrunsBatch || shifted
    ? { release_episodes: Math.max(count, highest), series_episodes: seriesEpisodes }
    : undefined
}
