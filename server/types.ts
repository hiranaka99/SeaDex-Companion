// oxlint-disable-next-line typescript/no-explicit-any -- Parsed JSON from external services is read loosely across the server; narrowing it to unknown is a separate migration.
export type JsonObject = Record<string, any>

export type {
  Config,
  ScanSchedule,
  ScanTrigger,
  ResultItem,
  Release,
  PublicConfig,
  ConfigUpdate,
  LibraryScope,
  ArrInstanceConfig,
  ReleasePreferences,
  PrivateSource,
} from '../shared/contracts.js'
import type { BundledSpecial, EpisodeMisfit, ExclusionKind, PrivateSource, ScanTrigger } from '../shared/contracts.js'
import type { TorrentFiles } from '../shared/file-summaries.js'
import type { ListedFile } from './episode-map.js'

/** Limits a scan to specific library items. Absent means the whole library. */
export interface ScanScope {
  sonarrIds?: number[]
  radarrIds?: number[]
  /** Item IDs of additional instances, keyed by instance identifier. */
  instances?: Record<string, number[]>
}

export interface ScanState {
  running: boolean
  progress: number
  total: number
  message: string
  error: string | null
  cancelled: boolean
  trigger: ScanTrigger | null
  source_errors: Record<string, string>
}

export interface ReleaseCandidate {
  releaseGroup: string
  tracker: string
  /** The release's own page on its tracker, when SeaDex lists one. */
  tracker_url?: string
  quality: string
  tags: string[]
  dual_audio?: boolean
  size: number
  file_count: number
  info_hashes: string[]
  is_best: boolean
  source_files?: { name: string; length: number }[]
  torrent_files?: TorrentFiles[]
  /** Torrents SeaDex lists without a public info hash, identified by their files. */
  private_sources?: PrivateSource[]
  selected_files?: string[]
  /** The bundled specials a listed release is downloaded with, which its selected files and size include. */
  bundled_specials?: BundledSpecial[]
  /** Why this candidate is never targeted. */
  excluded_by?: string
  excluded_kind?: ExclusionKind
  episode_misfit?: EpisodeMisfit
}

/**
 * What the pick compares a release on, as the part listing it takes it: of a Sonarr season's part, the files its season
 * scope takes; of a Radarr movie or a Sonarr season 0, the files labelled with the season it is read in, else the
 * whole release.
 */
export interface PickFacts {
  size: number
  /** The episodes the part's files are placed on, or the video files of a release taken whole. */
  file_count: number
  /** Whether the release holds every episode of the part. */
  complete: boolean
  /** The size of one episode, which the per-episode size limit judges. */
  episode_bytes: number
}

/** A release one part lists, as the season scope hands it to the pick. */
export interface ScopedCandidate {
  /**
   * The release as the part lists it before the pick: the whole release, or a split season's own episodes, with the
   * episode map's misfit. The assessment adds its exclusions here.
   */
  release: ReleaseCandidate
  facts: PickFacts
  /**
   * What the part takes of the release once it is listed (`listedRelease`): its files, their size and count, and its
   * bundled specials, with a Sonarr season's missing episodes. Absent where the part takes the release as listed.
   */
  scope?: SeasonScope
}

/**
 * The season scope of a release one Sonarr season's part lists: the files the part takes of its own episodes, their
 * size, and the part's episodes no file lands on, which the pick and the per-episode size limit judge; and beside
 * them the part's bundled specials, which they ignore.
 */
export interface SeasonScope extends Pick<ReleaseCandidate, 'size' | 'selected_files'> {
  /** The episodes the part's files are placed on; of a release taken whole, its video files. */
  file_count: number
  /**
   * The part's episodes no file of the release lands on. Absent for a release taken whole, as nothing says which of
   * its episodes it holds, and for one excluded for its episode order.
   */
  missing_episodes?: number[]
  /** Files placed on this part, with their Sonarr numbers. Kept only until the target is picked. */
  episode_files?: { file: ListedFile; episodes: number[] }[]
  /** The part's bundled specials of the release, outside `size` and `selected_files`. */
  bundled_specials?: BundledSpecialFile[]
}

/** A bundled special as a season scope takes it: Sonarr's special, and the release's file of it. */
export interface BundledSpecialFile {
  special: SonarrEpisode
  file: ListedFile
}

export interface ChainPart {
  id: number
  episodeCount: number | null
  /** The entry's title as shown: AniList's English one, else its romaji one. */
  title?: string
  /**
   * Every title AniList gives the entry, English and romaji, which pick its files of a multi-series release: file
   * names carry either.
   */
  titles?: string[]
  cover?: string
  banner?: string
}

export interface ChainEntry {
  season: number
  id: number
  ids: number[]
  parts: ChainPart[]
  episodeCount?: number | null
  cover?: string | null
  banner?: string | null
}

/** One library file with its exact size, as reported by Sonarr or Radarr. */
export interface LocalFile {
  size: number
  /** Episode numbers the file holds; empty for a movie. */
  episodes: number[]
  group: string
}
export interface LocalSeason {
  groups: string[]
  size: number
  episode_numbers?: number[]
  episode_count?: number | null
  missing_episode_count?: number
  groups_by_episode?: Record<string, number[]>
  sizes_by_episode?: Record<string, number>
  files?: LocalFile[]
  /** Whether Sonarr monitors the season, or Radarr the movie (stored as season 0). */
  monitored?: boolean
  /**
   * Sonarr seasons only: every episode Sonarr lists for the season has a file, unaired episodes included, as the
   * season's statistics count them. False when Sonarr gives no statistics.
   */
  every_episode_has_file?: boolean
}
/**
 * One of Sonarr's episodes of a series, in the series' episode order. A regular episode (season and episode above 0)
 * carries its absolute number; a special (season 0) carries its title when Sonarr has it, and its absolute number when
 * Sonarr numbers it among the regular episodes. Either carries its air date when Sonarr has one.
 */
export interface SonarrEpisode {
  season: number
  episode: number
  /**
   * Always set on a regular episode: Sonarr's own absolute number, or the episode's place among the series' regular
   * episodes in season and episode order when Sonarr does not number every regular episode. Set on a special only when
   * Sonarr numbers it and the regular episodes carry Sonarr's own absolute numbers, so a special's absolute number is
   * always comparable with theirs.
   */
  absolute?: number
  /** Specials only. */
  title?: string
  /** The air date as Sonarr reports it (`YYYY-MM-DD`). */
  air_date?: string
}
export interface LocalItem {
  arr: 'Sonarr' | 'Radarr'
  /** Identifier and name of an additional instance; absent for the first instance of each kind. */
  instance?: string
  instance_name?: string
  id: number
  title: string
  slug?: string
  /** Tag IDs the title carries in Sonarr or Radarr. */
  tags?: number[]
  /** Sonarr's alternate (scene) titles; `season` is null when a title applies to every season. */
  alternate_titles?: { title: string; season: number | null }[]
  /** Sonarr v5 only: the series' episode order (`official` for aired order, `dvd`…); absent when unknown. */
  episode_order?: string
  /**
   * Sonarr only: every episode of the series, sorted by season and episode, also of seasons `seasons` leaves out (not
   * aired, no files), since a release can hold episodes of any season.
   */
  episodes?: SonarrEpisode[]
  seasons: Record<number, LocalSeason>
}
export interface SeaDexEntry {
  url: string
  /** SeaDex's notes for the entry; empty when it gives none. */
  notes: string
  /**
   * The entry's releases as SeaDex lists them: one per torrent with every file it holds, or several complementary
   * torrents merged, at the size and file count of the whole release. Empty when SeaDex lists no torrent.
   *
   * In an entry `seadexBest` built, this is a getter: the first read merges the entry's complementary uploads and
   * replaces the getter with the merged list, so later reads cost nothing. Anything that reads every property, such as
   * `JSON.stringify`, a spread or `structuredClone`, reads it too and so merges the entry. Assigning it sets the list
   * without merging.
   */
  releases: ReleaseCandidate[]
}
