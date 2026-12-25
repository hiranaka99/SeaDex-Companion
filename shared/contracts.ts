import type { AllDownloadProgress, DownloadJobStatus, DownloadMode } from './download-contracts.js'
import type { SummarizedFiles, TorrentFiles, TorrentSummary } from './file-summaries.js'

export interface ProwlarrCoverage {
  trackers: string[]
  usenet: boolean
}

export interface PrivateSource {
  id: string
  page?: string
  /** Listed only for a release merged from several sources. */
  episodes?: number[]
  files: { name: string; length: number }[]
}

export interface PrivateSourceSummary extends Omit<PrivateSource, 'files'>, SummarizedFiles {}

export interface AuthState {
  setup_required: boolean
  authenticated: boolean
  username: string | null
}

export type ArrKind = 'sonarr' | 'radarr'

export interface LibraryScope {
  anime_only: boolean
  include_tags: string[]
  exclude_tags: string[]
  root_folders: string[]
}

export interface ArrInstanceConfig {
  id: string
  kind: ArrKind
  name: string
  url: string
  key: string
  category: string
  sabnzbd_category: string
  scope: LibraryScope
}

export interface PublicArrInstance extends ArrInstanceConfig {
  key_configured: boolean
}

export interface ReleasePreferences {
  size: 'largest' | 'smallest'
  dual_audio: boolean
  max_episode_gb: number
  ignored_groups: string[]
  ignored_trackers: string[]
  accept_alternatives: boolean
  strict: boolean
}

export type TrackerMode = 'public' | 'private' | 'reachable'

export interface EpisodeSelection {
  covered: number[]
  held: number[]
  target: number[]
  wanted: number[]
  local_size?: number
  scope?: 'narrowed' | 'inseparable'
}

/** The first cut is the one a download takes unless another is chosen. */
export interface EpisodeCuts {
  episodes: number[]
  cuts: { file: string; label: string; size: number }[]
}

export interface Release {
  kind: 'best' | 'alt'
  part?: string
  url?: string
  releaseGroup: string
  tracker: string
  tracker_url?: string
  quality: string
  tags: string[]
  dual_audio?: boolean
  size: number
  listed_size?: number
  info_hashes: string[]
  torrent_available: boolean
  selected_files?: string[]
  cuts?: EpisodeCuts[]
  bundled_specials?: BundledSpecial[]
  torrent_files?: TorrentFiles[]
  private_sources?: PrivateSource[]
  target?: boolean
  episode_selection?: EpisodeSelection
  ownership?: Ownership
  /** The library's bytes per episode, for the episodes that make the release `mismatched`. */
  mismatched_sizes?: Record<string, number>
  excluded_by?: string
  whole_release?: WholeRelease
  excluded_kind?: ExclusionKind
  episode_misfit?: EpisodeMisfit
}

export interface BundledSpecial {
  episode: number
  title?: string
  file: string
}

export interface WholeRelease {
  seasons: number[]
  held: number[]
}

export type ExclusionKind = 'preferences' | 'unreachable_tracker' | 'episode_order'

/**
 * Ownership of a listed release (see `GLOSSARY.md`). Judge its covered episodes, or the whole part
 * when Sonarr gives no per-episode groups.
 * - `verified`: all the files match by size.
 * - `sibling`: the files match another release of the same group.
 * - `mismatched`: the group's files differ in size and another listed release does not explain the difference.
 * - `named`: all episodes are held, with names filling in where sizes are unknown.
 * - `partial`: only some episodes are held from this release.
 * - `none`: none of the episodes are held from this release.
 */
export type Ownership = 'verified' | 'sibling' | 'mismatched' | 'named' | 'partial' | 'none'
export const OWNERSHIPS: readonly Ownership[] = ['verified', 'sibling', 'mismatched', 'named', 'partial', 'none']

export interface EpisodeMisfit {
  release_episodes: number
  series_episodes: number
  episode_order?: string
}

export type PartOutcome =
  'listed' | 'not_listed' | 'no_releases' | 'none_in_scope' | 'private_only' | 'outside_preferences'
export const PART_OUTCOMES: readonly PartOutcome[] = [
  'listed',
  'not_listed',
  'no_releases',
  'none_in_scope',
  'private_only',
  'outside_preferences',
]

export interface SeaDexRelease {
  group: string
  tracker: string
  best: boolean
  quality: string
  tags: string[]
  dual_audio: boolean
  size: number
  torrents: string[]
  /** The same release on other trackers, left out when there are none. */
  copies?: SeaDexCopy[]
}

export type SeaDexCopy = Pick<SeaDexRelease, 'tracker' | 'best' | 'dual_audio' | 'size' | 'torrents'>

export interface SeaDexPartListing {
  releases: SeaDexRelease[]
  notes?: string
}

export interface PartRecord {
  label: string
  anilist_id: number | null
  url?: string
  outcome: PartOutcome
  settled: boolean
  holders: string[]
  partial_holders: string[]
  uncovered_episodes?: number[]
  sonarr_episodes?: number[]
  local_size?: number
  notes?: string
  seadex_listing?: SeaDexPartListing
  ignored: boolean
  ignore_kind?: IgnoreKind
}

export type IgnoreKind = 'always' | 'until_targets_change'
export const IGNORE_KINDS: readonly IgnoreKind[] = ['always', 'until_targets_change']

export interface ResultItem {
  unseen_changes?: ReleaseChange[]
  key: string
  group_id: number | null
  arr: string
  instance?: string
  instance_name?: string
  title: string
  season: number | null
  split_seasons?: number[]
  later_part_announced?: boolean
  status: 'upgrade' | 'best' | 'missing' | 'partial' | 'uncovered'
  match_status?: 'matched' | 'unmatched'
  missing_episode_count?: number
  upgrade_available?: boolean
  have: string[]
  parts?: PartRecord[]
  precise_part_ownership?: boolean
  /** The episodes the library holds from each group, by Sonarr's number. Absent in results saved by 3.6.3 or earlier. */
  held_episodes?: Record<string, number[]>
  local_size: number
  best_group: string | null
  best_size: number
  releases: Release[]
  url: string | null
  notes: string | null
  image: string | null
  banner: string | null
  anilist_id: number | null
  season_mapping_ids?: number[]
  search_titles?: string[]
  arr_url: string | null
  library_key?: string
  mapping_override?: boolean
  season_mapping_override?: boolean
  excluded?: boolean
  ignore_kind?: IgnoreKind
}

export interface ReleaseChangeDetail {
  kind: 'best' | 'alternative' | 'updated' | 'removed' | 'regression'
  description: string
  part?: string
  release_replacement?: { previous: string; next: string; torrent_changed: boolean }
  note_change?: { previous: string | null; next: string | null }
}

export interface ReleaseChange extends ReleaseChangeDetail {
  id: string
  detected_at: string
}

export type ScanTrigger = 'manual' | 'scheduled' | 'sonarr' | 'radarr' | 'sonarr+radarr' | 'import'

export type ScanChangeType = 'regression' | 'upgrade' | 'resolved' | 'changed' | 'new' | 'removed'

/** Most important first: a scan with more changes than its history entry holds loses the last ones. */
export const SCAN_CHANGE_TYPES: readonly ScanChangeType[] = [
  'regression',
  'upgrade',
  'resolved',
  'changed',
  'new',
  'removed',
]

export interface ScanHistoryChange {
  library_key?: string
  type: ScanChangeType
  key: string
  title: string
  arr: string
  season: number
  best_group: string | null
  from: string | null
  to: string | null
  details?: string[]
  release_changes?: ReleaseChangeDetail[]
}

export interface ScanHistoryEntry {
  id: string
  run_at: string
  trigger?: ScanTrigger
  duration_seconds?: number
  outcome?: 'success' | 'partial' | 'cancelled' | 'failed'
  scanned_titles?: number
  source_errors?: Record<string, string>
  error?: string
  counts: Record<string, number>
  /** Every change the scan found, also those left out of `changes`. Absent in scans saved by 3.6.3 or earlier. */
  change_counts?: Partial<Record<ScanChangeType, number>>
  changes: ScanHistoryChange[]
}

export interface ScannedDataInfo {
  cache_entries: number
  results: number
  last_run: string | null
  cache_valid: boolean
  results_valid: boolean
}

export interface ScanSchedule {
  enabled: boolean
  mode: 'interval' | 'daily' | 'weekly'
  interval_minutes: number
  times: string[]
  weekdays: number[]
  timezone: string
  missed_run: 'run_once' | 'skip'
}

export interface Config {
  sonarr_url: string
  sonarr_key: string
  radarr_url: string
  radarr_key: string
  sonarr_category: string
  radarr_category: string
  sonarr_scope: LibraryScope
  radarr_scope: LibraryScope
  arr_instances: ArrInstanceConfig[]
  release_preferences: ReleasePreferences
  tracker_mode: TrackerMode
  verify_release_files: boolean
  arr_tags_enabled: boolean
  arr_tag_best: string
  arr_tag_upgrade: string
  arr_tag_unlisted: string
  arr_tag_review: string
  arr_unmonitor_best_owned: boolean
  qbittorrent_url: string
  qbittorrent_user: string
  qbittorrent_pass: string
  download_mode: DownloadMode
  sabnzbd_url: string
  sabnzbd_key: string
  sabnzbd_sonarr_category: string
  sabnzbd_radarr_category: string
  animetosho_enabled: boolean
  animetosho_url: string
  amenzb_enabled: boolean
  amenzb_url: string
  amenzb_key: string
  prowlarr_enabled: boolean
  prowlarr_url: string
  prowlarr_key: string
  prowlarr_background_search: boolean
  prowlarr_search_limit: number
  prowlarr_fetch_limit: number
  webhook: string
  notify_enabled: boolean
  notify_import_problems: boolean
  datetime_format: string
  scan_schedule: ScanSchedule
  send_usage_data: boolean
  /** Credentials lost with their encryption key and not entered again, nor said to be unneeded. */
  lost_credentials: CredentialId[]
}

export const SECRET_CONFIG_KEYS = [
  'sonarr_key',
  'radarr_key',
  'qbittorrent_pass',
  'sabnzbd_key',
  'amenzb_key',
  'prowlarr_key',
  'webhook',
] as const
export type SecretConfigKey = (typeof SECRET_CONFIG_KEYS)[number]
/** An additional Sonarr or Radarr instance's key is named by its ID. */
export type CredentialId = SecretConfigKey | `arr:${string}`

export type PublicConfig = Omit<Config, 'arr_instances'> & {
  arr_instances: PublicArrInstance[]
  credentials_problem: string | null
} & { [Key in SecretConfigKey as `${Key}_configured`]: boolean }
export type ConfigUpdate = Partial<Config> & { clear_secrets?: SecretConfigKey[] }

export interface ArrScopeOptions {
  tags: string[]
  root_folders: string[]
}

export interface LibraryRelease extends Omit<Release, 'torrent_files' | 'private_sources'> {
  torrent_files?: TorrentSummary[]
  private_sources?: PrivateSourceSummary[]
}

export interface LibraryResult extends Omit<ResultItem, 'releases' | 'parts' | 'search_titles' | 'held_episodes'> {
  releases: LibraryRelease[]
  parts?: Omit<PartRecord, 'seadex_listing' | 'sonarr_episodes'>[]
}

export type AnyRelease = Release | LibraryRelease

export interface ResultsResponse {
  results: LibraryResult[]
  last_run: string | null
  results_revision: string
}

export interface ReleaseFiles extends Pick<
  Release,
  'selected_files' | 'bundled_specials' | 'torrent_files' | 'private_sources'
> {
  identity: string
}

export interface SeasonFiles {
  key: string
  releases: ReleaseFiles[]
}

export interface TitleFiles {
  library_key: string
  results_revision: string
  seasons: SeasonFiles[]
}

export interface ResultsMutation {
  ok: boolean
  previous_results_revision: string
  results_revision: string
}

export interface IgnoreRuleChange extends ResultsMutation {
  excluded: boolean
}

export interface ReleaseChangeReview extends ResultsMutation {
  reviewed: number
}

export interface ReleaseChangeRestore extends ResultsMutation {
  restored: number
}

export interface Status {
  results_revision?: string
  scan_revision?: string
  settings_changed?: boolean
  running: boolean
  progress: number
  total: number
  message: string
  error: string | null
  cancelled: boolean
  trigger: ScanTrigger | null
  source_errors: Record<string, string>
  last_run: string | null
  next_check: number | null
  webhook_scan: { queued: boolean; due_at: number | null; sources: Array<'sonarr' | 'radarr'> }
  usenet_prefetch?: UsenetPrefetchProgress
  active_downloads?: ActiveDownloads
  active_download_job_id?: string | null
}

export interface ActiveDownloads {
  count: number
  revision: string
  finished: string
}

export interface UsenetPrefetchProgress {
  running: boolean
  checked: number
  total: number
  paused?: { provider: { id: string; label: string }; resume_in_seconds: number; rate_limited: boolean }[]
  search?: { checked: number; total: number }
}

export interface UsenetSearchSummary {
  finished_at: string
  searched: number
  with_candidates: number
  without_candidates: number
  failed: number
  deferred: number
  queries: { indexer: string; count: number }[]
}

export interface ProwlarrSearchStatus {
  eligible_sources: number
  pending_sources: number
  usenet_indexers: number | null
  summary?: UsenetSearchSummary
}

export const LIVE_HEARTBEAT_MS = 20_000

export interface LogLine {
  id: string
  line: string
}

export interface LiveEventData {
  status: Status
  download_job: DownloadJobStatus
  downloads: AllDownloadProgress
  log: LogLine
  log_reset: { id: string }
}

export type LiveEventName = keyof LiveEventData

export type LiveTopic = 'status' | 'download_job' | 'downloads'

export function parseLogLineId(id: string | null | undefined): { epoch: string; number: number } | null {
  const cut = id?.lastIndexOf('.') ?? -1
  if (!id || cut <= 0) return null
  const number = Number(id.slice(cut + 1))
  return Number.isInteger(number) ? { epoch: id.slice(0, cut), number } : null
}
