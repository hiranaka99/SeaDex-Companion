import { boundedMemo } from '../shared/bounded-memo.js'
import {
  BRACKETED,
  CREDITLESS,
  PATH_SEPARATOR,
  VIDEO_FILE,
  episodeFromFilename,
  episodeTitle,
  separatesEpisode,
  type ParsedEpisode,
} from '../shared/releases.js'
import type { EpisodeMisfit } from '../shared/contracts.js'
import type { ReleaseCandidate, SonarrEpisode } from './types.js'

export type ListedFile = { name: string; length: number }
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

export const holdsUnreadEpisodes = (files: ListedFile[]): boolean =>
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

const NAMINGS = ['labelled', 'named', 'numbered'] as const

const naming = ({ episode }: EpisodeFile): (typeof NAMINGS)[number] =>
  !episode.explicit ? 'numbered' : episode.season === null ? 'named' : 'labelled'

export function numberedEpisodes(files: ListedFile[]): EpisodeFile[] {
  const parsed = files.flatMap(file => {
    if (inExtrasFolder(file.name)) return []
    const episode = episodeFromFilename(file.name)
    return episode && Number.isInteger(episode.episode) ? [{ file, episode }] : []
  })
  const count = { labelled: 0, named: 0, numbered: 0 }
  for (const item of parsed) if (item.episode.season !== 0) count[naming(item)]++
  const common = NAMINGS.reduce((most, way) => (count[way] > count[most] ? way : most))
  return parsed.filter(item => item.episode.season === 0 || naming(item) === common)
}

const WORD_SEPARATOR = /[^\p{L}\p{N}]+/u
const ORDINAL = /^(\d+)(?:st|nd|rd|th)$/
const TITLE_SPACING = /[\s._]+/g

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

function titleLikeness(left: Set<string>, right: Set<string>): number {
  if (left.size && [...left].join('') === [...right].join('')) return 1
  const shared = [...left].filter(word => right.has(word)).length
  return shared / (left.size + right.size - shared || 1)
}

const writtenTitle = (title: string): string => title.normalize('NFKD').toLowerCase().replace(TITLE_SPACING, ' ').trim()

const writtenSeries = boundedMemo(25_000, writtenTitle)

const fileSeries = (item: EpisodeFile): string => writtenSeries(episodeTitle(item.file.name) || '')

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

const FILE_VERSION = /\d[ ._]?v(\d{1,2})(?!\d)/i

const baseName = (name: string): string => name.split(PATH_SEPARATOR).pop() || ''

const fileVersion = (name: string): number => Number(baseName(name).match(FILE_VERSION)?.[1] ?? 1)

function preferredFile(left: string, right: string, versionOf: (name: string) => number): boolean {
  const newer = versionOf(left) - versionOf(right)
  if (newer) return newer > 0
  if (separatesEpisode(left) !== separatesEpisode(right)) return separatesEpisode(left)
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

export function cutNames(names: string[]): string[] {
  const words = names.map(cutWords)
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

function oneFileEach<File extends EpisodeFile>(files: File[], episodeOf: (file: File) => string): File[] {
  const keys = new Map(files.map(item => [item, `${episodeOf(item)}\0${fileSeries(item)}`]))
  if (new Set(keys.values()).size === files.length) return files
  const contentOf = (item: File) => `${keys.get(item)}\0${cutLabel(item.file.name)}\0${besideVersion(item.file.name)}`
  const latest = preferredEach(files, contentOf, cutVersion)
  const kept = new Set(preferredEach(latest, item => keys.get(item)!, fileVersion))
  return files.filter(item => kept.has(item))
}

function otherCuts<File extends EpisodeFile>(
  files: File[],
  taken: ReadonlyMap<ListedFile, unknown>,
  episodeOf: (file: File) => string,
): File[] {
  if (files.length === taken.size) return []
  const cutOf = (item: File) => `${episodeOf(item)}\0${cutLabel(item.file.name)}`
  const takenCuts = new Set(files.flatMap(item => (taken.has(item.file) ? [cutOf(item)] : [])))
  return preferredEach(
    files.filter(item => !takenCuts.has(cutOf(item))),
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

export interface EpisodeMapInput {
  files: ListedFile[]
  episodes: SonarrEpisode[]
  anchor: EpisodeAnchor
  titles?: string[]
  alsoListedFor?: number[]
  anilistEpisodes?: number
  episodeOrder?: string
}

export interface PlacedFile {
  file: ListedFile
  episode: EpisodeRef | null
  also?: EpisodeRef[]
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
    episodes.set(episodeKey(episode), { season: episode.season, episode: episode.episode })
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
}

interface Numberings {
  ways: NumberingWay[]
  runsIntoListed: (file: EpisodeFile) => boolean
}

/**
 * The ways a release can number its episodes, in the order they win a tie: as Sonarr numbers them (a season label, or
 * an absolute number); counted through the regular episodes, as TVDB numbers some specials among the absolute ones;
 * from the first episode of the entry's season or of the entry; from the first episode of the anchor. Numbers run past
 * a season's end only into `listed` seasons, the evidence of a multi-season batch.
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
    const absolute = episode.explicit ? undefined : index.byAbsolute.get(episode.episode)
    return absolute?.season === episode.season ? absolute : null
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
  const ways: NumberingWay[] = [
    { numbering: sonarr },
    ...(countsSpecials ? [{ numbering: throughSeries, byCoverageAlone: true }] : []),
    // Counted from the entry's start, an upload of a later split season would read as the entry's first episodes.
    ...(entryStart === undefined || labelsSplitSeasons ? [] : [{ numbering: countedFrom(entryStart) }]),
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

function starts(index: EpisodeIndex, anchor: EpisodeAnchor) {
  const seasonStart = index.place.get(episodeKey({ season: anchor.season, episode: 1 }))
  return {
    entryStart: anchor.entryStart === undefined ? seasonStart : anchor.entryStart - 1,
    partStart: index.place.get(episodeKey({ season: anchor.season, episode: anchor.episodes[0] })),
  }
}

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

function primarySeason(numbered: EpisodeFile[], season: number): number | null {
  const frequency = new Map<number, number>()
  for (const { episode } of numbered)
    if (episode.season !== null) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  if (frequency.has(season)) return season
  return [...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null
}

const outscores = (left: number[], right: number[]): boolean =>
  (left.map((value, at) => value - right[at]).find(Boolean) ?? 0) > 0

/**
 * A release numbers its episodes one way throughout: the way that covers most of the anchor's episodes, then places
 * most files, then most in the anchor's own season. Ties go to the first in `numberings`.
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
  const episodeFiles = numberedEpisodes(files)
  const numbered = episodeFiles.filter(({ episode }) => episode.season !== 0)
  const target = new Set(anchor.episodes.map(episode => episodeKey({ season: anchor.season, episode })))
  const primary = primarySeason(numbered, anchor.season)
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
    const inSeries = seriesFiles(landed, titles, item => episodeKey(item.to))
    const placed = new Map(
      oneFileEach(inSeries, item => episodeKey(item.to)).map(item => [item.file, item.to] as const),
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
      inSeries,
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
  const whole = !placed.some(own) && holdsUnreadEpisodes(files)
  const taken = placed.flatMap(item => (own(item) || leading.has(item.file) ? [item.file] : []))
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
    primaryFiles.filter(item => !runsIntoListed(item)),
    best.placed,
    anilistEpisodes,
  )
  return {
    files: placed,
    taken: whole ? files : taken,
    whole,
    missing: anchor.episodes.filter(episode => !held.has(episode)),
    alternateCuts: otherCuts(best.inSeries, best.placed, item => episodeKey(item.to)).map(item => ({
      file: item.file,
      episode: { season: item.to.season, episode: item.to.episode },
      also: following(item, item.to).map(({ season, episode }) => ({ season, episode })),
    })),
    ...(misfit ? { misfit: { ...misfit, ...(episodeOrder ? { episode_order: episodeOrder } : {}) } } : {}),
  }
}

const FIT_ALLOWANCE = 2

/**
 * The release misfits when it labels more than `FIT_ALLOWANCE` episodes beyond those the season holds, or when it
 * numbers exactly AniList's count, well short of the season's, so each file combines episodes. An unlabelled number
 * never misfits the first way.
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
