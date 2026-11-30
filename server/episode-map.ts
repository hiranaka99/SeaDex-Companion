// The episode map: which Sonarr episode each file of a release is, and which of its files a SeaDex entry's episodes
// take. Pure: it reads no network, no clock and no library state.

import { CREDITLESS, VIDEO_FILE, episodeFromFilename, type ParsedEpisode } from '../shared/releases.js'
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
}

const key = (episode: EpisodeRef) => `${episode.season}:${episode.episode}`

/** Sonarr's regular episodes of one series in season and episode order, ready for lookups. */
interface EpisodeIndex {
  regular: SonarrEpisode[]
  /** Each regular episode's place in `regular`, by `season:episode`. */
  place: Map<string, number>
  byAbsolute: Map<number, SonarrEpisode>
}

function episodeIndex(episodes: SonarrEpisode[]): EpisodeIndex {
  const regular = episodes
    .filter(episode => episode.season > 0 && episode.episode > 0)
    .sort((left, right) => left.season - right.season || left.episode - right.episode)
  return {
    regular,
    place: new Map(regular.map((episode, place) => [key(episode), place])),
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
 * - counted from the first episode of the anchor itself, a later part ("Show Part 2 - 01").
 * Counted from a start, a season label counts only when it is the release's own season, `primary`.
 */
function numberings(index: EpisodeIndex, anchor: EpisodeAnchor, primary: number | null): Numbering[] {
  const sonarr: Numbering = ({ episode }) => {
    if (episode.season === null) return index.byAbsolute.get(episode.episode) ?? null
    const place = index.place.get(key({ season: episode.season, episode: episode.episode }))
    return place === undefined ? null : index.regular[place]
  }
  const countedFrom =
    (start: number): Numbering =>
    ({ episode }) =>
      episode.episode >= 1 && (episode.season === null || episode.season === primary)
        ? (index.regular[start + episode.episode - 1] ?? null)
        : null
  const seasonStart = index.place.get(key({ season: anchor.season, episode: 1 }))
  const entryStart = anchor.entryStart === undefined ? seasonStart : anchor.entryStart - 1
  const partStart = index.place.get(key({ season: anchor.season, episode: anchor.episodes[0] }))
  return [
    sonarr,
    ...(entryStart === undefined ? [] : [countedFrom(entryStart)]),
    ...(partStart === undefined || partStart === entryStart ? [] : [countedFrom(partStart)]),
  ]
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
 * to the way listed first in `numberings`.
 */
export function mapEpisodes({ files, episodes, anchor }: EpisodeMapInput): EpisodeMap {
  const index = episodeIndex(episodes)
  const numbered = numberedEpisodes(files).filter(({ episode }) => episode.season !== 0)
  const target = new Set(anchor.episodes.map(episode => key({ season: anchor.season, episode })))
  const tried = numberings(index, anchor, primarySeason(numbered, anchor.season)).map(numbering => {
    const placed = new Map(
      numbered.flatMap(item => {
        const episode = numbering(item)
        return episode ? [[item.file, episode] as const] : []
      }),
    )
    const distinct = (keep: (episode: SonarrEpisode) => boolean) =>
      new Set([...placed.values()].filter(keep).map(key)).size
    return {
      placed,
      score: [
        distinct(episode => target.has(key(episode))),
        distinct(() => true),
        distinct(episode => episode.season === anchor.season),
      ],
    }
  })
  const best = tried.reduce((chosen, numbering) => (outscores(numbering.score, chosen.score) ? numbering : chosen))
  const placed = files.map(file => {
    const to = best.placed.get(file)
    return { file, episode: to ? { season: to.season, episode: to.episode } : null }
  })
  const taken = placed.flatMap(({ file, episode }) => (episode && target.has(key(episode)) ? [file] : []))
  // A file whose episode cannot be read may be any episode of the entry.
  const whole = !taken.length && holdsUnreadEpisodes(files)
  return { files: placed, taken: whole ? files : taken, whole }
}
