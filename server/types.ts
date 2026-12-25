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

export interface ScanScope {
  sonarrIds?: number[]
  radarrIds?: number[]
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
  tracker_url?: string
  quality: string
  tags: string[]
  dual_audio?: boolean
  size: number
  listed_size?: number
  file_count: number
  info_hashes: string[]
  is_best: boolean
  source_files?: { name: string; length: number }[]
  torrent_files?: TorrentFiles[]
  private_sources?: PrivateSource[]
  selected_files?: string[]
  bundled_specials?: BundledSpecial[]
  excluded_by?: string
  excluded_kind?: ExclusionKind
  episode_misfit?: EpisodeMisfit
}

export interface PickFacts {
  size: number
  file_count: number
  complete: boolean
  episode_bytes: number
}

export interface ScopedCandidate {
  release: ReleaseCandidate
  facts: PickFacts
  scope?: SeasonScope
}

export interface SeasonScope extends Pick<ReleaseCandidate, 'size' | 'selected_files'> {
  file_count: number
  missing_episodes?: number[]
  episode_files?: { file: ListedFile; episodes: number[]; piece?: true }[]
  alternate_cuts?: { file: ListedFile; episodes: number[] }[]
  movie_file?: ListedFile
  bundled_specials?: BundledSpecialFile[]
}

export interface BundledSpecialFile {
  special: SonarrEpisode
  file: ListedFile
}

export interface ChainPart {
  id: number
  episodeCount: number | null
  year?: number
  title?: string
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

export interface LocalFile {
  size: number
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
  monitored?: boolean
  every_episode_has_file?: boolean
}
export interface SonarrEpisode {
  season: number
  episode: number
  absolute?: number
  title?: string
  /** How many parts of a story a regular episode's title names: 1 for "Part 3", 2 for "Parts 1 & 2". */
  title_parts?: number
  air_date?: string
  /** Sonarr says that its season, or the series, ends with this episode. */
  finale?: boolean
}
export interface LocalItem {
  arr: 'Sonarr' | 'Radarr'
  instance?: string
  instance_name?: string
  id: number
  tvdb_id?: number
  title: string
  year?: number
  other_titles?: string[]
  slug?: string
  tags?: number[]
  alternate_titles?: { title: string; season: number | null }[]
  episode_order?: string
  episodes?: SonarrEpisode[]
  seasons: Record<number, LocalSeason>
}
export interface SeaDexEntry {
  url: string
  notes: string
  releases: ReleaseCandidate[]
}
