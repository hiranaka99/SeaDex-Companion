import type { AllDownloadProgress, DownloadJobStatus, DownloadMode } from './download-contracts.js'
import type { SummarizedFiles, TorrentFiles, TorrentSummary } from './file-summaries.js'

/**
 * A torrent SeaDex lists on a private tracker, without a public info hash. Its file list identifies it, so a
 * copy found through Prowlarr can be checked file by file before it is downloaded.
 */
/** What the indexers configured in Prowlarr can find, so the UI only offers what will work. */
export interface ProwlarrCoverage {
  /** The asked-for tracker names (as SeaDex writes them) that Prowlarr has a private torrent indexer for. */
  trackers: string[]
  /** Prowlarr has at least one enabled Usenet indexer. */
  usenet: boolean
}

export interface PrivateSource {
  /** `files:<sha1>` of the sorted file names and sizes. */
  id: string
  /** The torrent's page on its tracker, when SeaDex links one. */
  page?: string
  /** Every file of the torrent, with exact sizes. */
  files: { name: string; length: number }[]
}

/** A private-tracker torrent as the library results carry it: its identity, page and summary, without its file list. */
export interface PrivateSourceSummary extends Omit<PrivateSource, 'files'>, SummarizedFiles {}

export interface AuthState {
  setup_required: boolean
  authenticated: boolean
  username: string | null
}

export type ArrKind = 'sonarr' | 'radarr'

/** Which titles of one Sonarr or Radarr instance a scan considers. Empty lists mean no restriction. */
export interface LibraryScope {
  /** Sonarr only: keep series whose type is Anime. */
  anime_only: boolean
  /** Keep only titles carrying at least one of these tag labels. */
  include_tags: string[]
  /** Skip titles carrying any of these tag labels. */
  exclude_tags: string[]
  /** Keep only titles stored under one of these root folders. */
  root_folders: string[]
}

/** An additional Sonarr or Radarr instance. The first of each kind keeps its dedicated settings. */
export interface ArrInstanceConfig {
  /** Immutable identifier; part of result and rule keys. */
  id: string
  kind: ArrKind
  /** Unique display name, also used for scan errors. */
  name: string
  url: string
  key: string
  /** qBittorrent category this instance imports from. */
  category: string
  /** SABnzbd category this instance imports from. */
  sabnzbd_category: string
  scope: LibraryScope
}

export interface PublicArrInstance extends ArrInstanceConfig {
  key_configured: boolean
}

/** How targets are chosen for a part and for the stretches of episodes its releases cover. */
export interface ReleasePreferences {
  /** Which release to target when several qualify. */
  size: 'largest' | 'smallest'
  /** Target a dual-audio release whenever SeaDex lists one. */
  dual_audio: boolean
  /** Releases above this size per episode are never targeted. 0 disables the limit. */
  max_episode_gb: number
  ignored_groups: string[]
  ignored_trackers: string[]
  /** Owning a listed alternative counts as having the best release, and alternatives may be targeted. */
  accept_alternatives: boolean
  /** Only the target chosen for an episode settles it. */
  strict: boolean
}

/**
 * Which SeaDex releases the app works with. `public` leaves out every release without a public torrent
 * (private trackers); `private` also lists those for manual download. `reachable` lists them too, but a target
 * on a private tracker Prowlarr has no indexer for gives way to the best release that can be fetched.
 */
export type TrackerMode = 'public' | 'private' | 'reachable'

/** Sonarr numbers for a release where ownership or targeting varies within the part. */
export interface EpisodeSelection {
  covered: number[]
  held: number[]
  /** Episodes this release leads, including the ones already settled. */
  target: number[]
  /** Unsettled episodes for which this row is a download option. */
  wanted: number[]
  /** Local bytes replaced by this option, when Sonarr reports them. */
  local_size?: number
  /** Original listing before narrowing to wanted files. An inseparable selection requires an explicit whole send. */
  scope?: 'narrowed' | 'inseparable'
  listed_size?: number
  listed_hashes?: string[]
}

export interface Release {
  kind: 'best' | 'alt'
  part?: string
  /** The SeaDex page that lists this release. */
  url?: string
  releaseGroup: string
  tracker: string
  /** The release's own page on its tracker. */
  tracker_url?: string
  quality: string
  tags: string[]
  dual_audio?: boolean
  size: number
  info_hashes: string[]
  /** Static availability of usable torrent hashes. Usenet availability is a separate lookup. */
  torrent_available: boolean
  selected_files?: string[]
  /**
   * The bundled specials (see `GLOSSARY.md`) the release is downloaded with for its season or part, which its
   * selected files and size include.
   */
  bundled_specials?: BundledSpecial[]
  torrent_files?: TorrentFiles[]
  /** Private-tracker torrents behind this release, which only Prowlarr can find. Empty for public releases. */
  private_sources?: PrivateSource[]
  /** The saved preferences target this release for the part or one of its stretches. */
  target?: boolean
  episode_selection?: EpisodeSelection
  /** Why the library holds this release, or does not (see `GLOSSARY.md`); absent means `none`. */
  ownership?: Ownership
  /**
   * Why this release is never offered for download: a preference that excludes it; in reachable-tracker mode, a
   * private tracker Prowlarr cannot reach while another release can be fetched; or episode numbering that does not
   * fit the series' episode order.
   */
  excluded_by?: string
  /**
   * A safe whole release linked across split seasons. A narrowed episode selection can have a single
   * linked season. Incompatible numbering on any sibling suppresses this link.
   */
  whole_release?: WholeRelease
  /** What kind of reason `excluded_by` gives. Results saved before kinds existed leave it out. */
  excluded_kind?: ExclusionKind
  /** For an episode-order exclusion: the episode counts that disagree. */
  episode_misfit?: EpisodeMisfit
}

/** A bundled special: Sonarr's special, by its episode number in season 0 and its title, and the release's file of it. */
export interface BundledSpecial {
  episode: number
  /** Sonarr's title of the special, when Sonarr has one. */
  title?: string
  file: string
}

/** The split seasons a release covers as a whole, and those of them that already hold it. */
export interface WholeRelease {
  seasons: number[]
  held: number[]
}

/**
 * Why a listed release is an excluded release. `preferences` and `unreachable_tracker` still allow a single
 * download; `episode_order` allows none, because Sonarr would import its files onto the wrong episodes.
 */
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

/** A release whose episode numbering cannot fit the series' episode order. */
export interface EpisodeMisfit {
  /** Regular episodes the release numbers the season with. */
  release_episodes: number
  /** Episodes the series has where the release would land. */
  series_episodes: number
  /** The series' episode order as Sonarr names it (`official`, `dvd`…), when Sonarr reports one. */
  episode_order?: string
}

/**
 * What SeaDex offers a part of a season (see `GLOSSARY.md`): releases to judge (`listed`), no entry for the part
 * (`not_listed`), an entry listing none (`no_releases`), an entry whose releases hold none of the part's episodes
 * (`none_in_scope`), only releases public-tracker mode leaves out (`private_only`), or only releases the preferences
 * rule out while the library does not settle the part (`outside_preferences`).
 */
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

/**
 * One part of a season as its result records it (see "Part" in `GLOSSARY.md`). Read it through the season-parts
 * reader (`shared/season-parts.ts`), never directly.
 */
export interface PartRecord {
  /** The part's key: its label, `''` for the unnamed part. Never shown. */
  label: string
  /** The part's AniList entry; null only in results saved before the entries were recorded. */
  anilist_id: number | null
  /** The part's SeaDex page; absent when SeaDex has no entry for the part. */
  url?: string
  outcome: PartOutcome
  /** The library holds releases that together settle the part. */
  settled: boolean
  /** The release groups holding every episode of the part. */
  holders: string[]
  /** The release groups holding some of its episodes. */
  partial_holders: string[]
  /** The part's episodes none of its listed releases covers; absent when every episode is covered or it is not known. */
  uncovered_episodes?: number[]
  /** The size of the part's files in the library; absent when it is not known. */
  local_size?: number
  /** SeaDex's notes for the part; absent when SeaDex gives none. */
  notes?: string
  /** The user ignored the part; set from the ignore rules when results are read. */
  ignored: boolean
  /** Which kind of ignore covers the part; absent when it is not ignored. Set when results are read. */
  ignore_kind?: IgnoreKind
}

/**
 * How long an ignore on a season or part lasts (see **Ignored** in `GLOSSARY.md`): until the user restores it
 * (`always`), or until a scan finds different targets for it than when it was ignored (`until_targets_change`).
 */
export type IgnoreKind = 'always' | 'until_targets_change'
export const IGNORE_KINDS: readonly IgnoreKind[] = ['always', 'until_targets_change']

export interface ResultItem {
  unseen_changes?: ReleaseChange[]
  key: string
  group_id: number | null
  arr: string
  /** Identifier of an additional Sonarr/Radarr instance; absent for the first instance of each kind. */
  instance?: string
  /** Display name of that additional instance. */
  instance_name?: string
  title: string
  season: number | null
  /**
   * The title's split seasons, this one among them, when this season is one: one continuous AniList entry whose TVDB
   * seasons add up exactly to its episode count.
   */
  split_seasons?: number[]
  status: 'upgrade' | 'best' | 'missing' | 'partial' | 'uncovered'
  match_status?: 'matched' | 'unmatched'
  missing_episode_count?: number
  upgrade_available?: boolean
  have: string[]
  /** The season's parts in layout order; none on an unmatched season. */
  parts?: PartRecord[]
  precise_part_ownership?: boolean
  local_size: number
  best_group: string | null
  best_size: number
  releases: Release[]
  url: string | null
  notes: string | null
  image: string | null
  banner: string | null
  anilist_id: number | null
  /**
   * The AniList entries of the season's manual season match, kept only on an unmatched season so the user can correct
   * or reset the choice. A matched season's entries are its parts'.
   */
  season_mapping_ids?: number[]
  /** Sonarr's alternate (scene) titles that apply to this season, used as Prowlarr search terms. */
  search_titles?: string[]
  arr_url: string | null
  library_key?: string
  mapping_override?: boolean
  season_mapping_override?: boolean
  /** The user ignored the whole season; set from the ignore rules when results are read. */
  excluded?: boolean
  /** Which kind of ignore covers the whole season; absent when it is not ignored. Set when results are read. */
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

export interface ScanHistoryChange {
  library_key?: string
  type: 'new' | 'upgrade' | 'resolved' | 'changed' | 'removed' | 'regression'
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
  /** Sonarr and Radarr instances beyond the first of each kind. */
  arr_instances: ArrInstanceConfig[]
  release_preferences: ReleasePreferences
  tracker_mode: TrackerMode
  /** Compare local file sizes with the listed release before counting it as owned. */
  verify_release_files: boolean
  /** Maintain SeaDex status tags on series and movies in Sonarr and Radarr. */
  arr_tags_enabled: boolean
  arr_tag_best: string
  arr_tag_upgrade: string
  arr_tag_unlisted: string
  arr_tag_review: string
  /**
   * Unmonitor in Sonarr each season a scan finds Best owned, not Ignored and with a file for every episode, and in
   * Radarr each movie it finds Best owned and not Ignored, so they stop searching for a release to replace it. Never
   * monitors anything again.
   */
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
  /** Search the indexers configured in Prowlarr for releases SeaDex lists on private trackers. */
  prowlarr_enabled: boolean
  prowlarr_url: string
  prowlarr_key: string
  /** Search Prowlarr's Usenet indexers in the background after each scan. Never fetches an NZB. */
  prowlarr_background_search: boolean
  /** Background searches per indexer per 24 hours; 0 is no limit from Companion. */
  prowlarr_search_limit: number
  /** NZB fetches per indexer per 24 hours; 0 is no limit from Companion. */
  prowlarr_fetch_limit: number
  webhook: string
  notify_enabled: boolean
  /** Also notify when a finished download is not imported by Sonarr or Radarr. */
  notify_import_problems: boolean
  datetime_format: string
  scan_schedule: ScanSchedule
  /** Send the anonymous usage report (`shared/usage-report.ts`) once a day. On unless the user turns it off. */
  send_usage_data: boolean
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

/** Configuration as the browser sees it: secrets are blanked and reported only as configured or not. */
export type PublicConfig = Omit<Config, 'arr_instances'> & {
  arr_instances: PublicArrInstance[]
} & { [Key in SecretConfigKey as `${Key}_configured`]: boolean }
export type ConfigUpdate = Partial<Config> & { clear_secrets?: SecretConfigKey[] }

/** Tags and root folders one Sonarr or Radarr instance offers for a library scope. */
export interface ArrScopeOptions {
  tags: string[]
  root_folders: string[]
}

/**
 * A listed release as the library results carry it (`LibraryResult`): every torrent and private source reduced to its
 * file summary and the files of the release's season scope. The complete file lists are in the title's manifest
 * (`TitleFiles`).
 */
export interface LibraryRelease extends Omit<Release, 'torrent_files' | 'private_sources'> {
  torrent_files?: TorrentSummary[]
  private_sources?: PrivateSourceSummary[]
}

/**
 * A season result as the browser reads it, from `GET /api/results`: without what only the server reads (`search_titles`
 * and complete file lists), each release a `LibraryRelease`. The server keeps the full `ResultItem`.
 */
export interface LibraryResult extends Omit<ResultItem, 'releases' | 'search_titles'> {
  releases: LibraryRelease[]
}

/** A listed release as either results carry it. */
export type AnyRelease = Release | LibraryRelease

/** The library results as `GET /api/results` sends them. */
export interface ResultsResponse {
  results: LibraryResult[]
  /** When the committed results were computed; null before the first finished scan. */
  last_run: string | null
  /** The revision of these results, as the status reports it, so a status poll can tell they are current. */
  results_revision: string
}

/**
 * A listed release's complete file lists: what Release details inspect (the file list, per-file sizes, episode ranges,
 * bundled specials and transfer names). `identity` is the release's `releaseIdentity`, so a reader holding other
 * results than the manifest was read from takes the lists only for the very release they are about.
 */
export interface ReleaseFiles extends Pick<
  Release,
  'selected_files' | 'bundled_specials' | 'torrent_files' | 'private_sources'
> {
  identity: string
}

/** One season result's release file lists, in the order of its releases. */
export interface SeasonFiles {
  /** The season result's key. */
  key: string
  releases: ReleaseFiles[]
}

/**
 * A library title's file manifest, as `GET /api/titles/:libraryKey/files` sends it: every season of the title with
 * the complete file lists of its releases, at one results revision.
 */
export interface TitleFiles {
  library_key: string
  /** The results revision the manifest was read at. */
  results_revision: string
  seasons: SeasonFiles[]
}

/**
 * The answer to a change of the results made in the library, such as marking release changes reviewed. It names the
 * results revision just before and just after the change: a reader that held the results of the revision before and
 * applied the same change to them holds the results of the revision after, and need not be sent them again.
 */
export interface ResultsMutation {
  ok: boolean
  /** The revision the results were at when the change was made. */
  previous_results_revision: string
  /** The revision the results are at once changed, as the status reports it next; the same when nothing changed. */
  results_revision: string
}

/** The answer to `POST /api/exclusions`: whether the season or part is now ignored. */
export interface IgnoreRuleChange extends ResultsMutation {
  excluded: boolean
}

/** The answer to `POST /api/release-changes/review`: how many of the given changes were marked reviewed. */
export interface ReleaseChangeReview extends ResultsMutation {
  reviewed: number
}

/** The answer to `POST /api/release-changes/restore`: how many reviewed changes are unseen again. */
export interface ReleaseChangeRestore extends ResultsMutation {
  restored: number
}

export interface Status {
  /** Changes whenever the results may have changed; a reader holding results of another revision reads them again. */
  results_revision?: string
  /** Scope, preference, or verification settings changed since the saved results were computed. */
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
  /** Background Usenet availability sweep; absent or not running when idle. */
  usenet_prefetch?: UsenetPrefetchProgress
  /** The app's downloads as the ledger knows them, read without asking the download clients. */
  active_downloads?: ActiveDownloads
  /** The bulk download job still running, from whichever tab or browser started it; null when none runs. */
  active_download_job_id?: string | null
}

/** How many of the app's downloads are still on their way, and a revision of the download ledger. */
export interface ActiveDownloads {
  /** Downloads sent and not yet finished, paused, failed or gone: the ones whose progress still moves. */
  count: number
  /** Changes whenever a download is sent, changes phase, or is removed, so a reader can tell to read progress again. */
  revision: string
  /**
   * Changes only when a download completes (first reaches complete or seeding) or is removed: what can change the
   * free space of its destination, while sending one or a change of phase on its way cannot.
   */
  finished: string
}

export interface UsenetPrefetchProgress {
  running: boolean
  checked: number
  total: number
  /** Providers and Prowlarr indexers the sweep is waiting on after rate limiting or repeated failures. */
  paused?: { provider: { id: string; label: string }; resume_in_seconds: number; rate_limited: boolean }[]
  /** Progress of the Prowlarr search sweep that follows the hash lookups, counted in sources. */
  search?: { checked: number; total: number }
}

/** What the latest background search sweep found. It is the measurement of what the indexers carry. */
export interface UsenetSearchSummary {
  finished_at: string
  /** Sources the sweep searched. */
  searched: number
  with_candidates: number
  without_candidates: number
  failed: number
  /** Sources left for a later sweep because an indexer reached its daily search limit. */
  deferred: number
  /** Queries each indexer received during the sweep. */
  queries: { indexer: string; count: number }[]
}

/** Answer of `GET /api/prowlarr/search-status`, for the Prowlarr settings card. */
export interface ProwlarrSearchStatus {
  /** Releases of the current library a file-list search can look for: private-tracker ones, and public ones the hash indexers lack. */
  eligible_sources: number
  /** Of those, the sources without a fresh search record; about one search per indexer each. */
  pending_sources: number
  /** Usenet indexers in Prowlarr; 0 when Prowlarr is off or its indexer list is not known. */
  usenet_indexers: number
  /** The latest finished sweep, when one ran. */
  summary?: UsenetSearchSummary
}

/**
 * How often the live event stream (`GET /api/events`) carries a `heartbeat` event, so proxies keep it open and the
 * browser finds a stream that stopped delivering (a dead connection, or a proxy holding events back). The browser
 * expects this pace until a stream's first heartbeat names its own.
 */
export const LIVE_HEARTBEAT_MS = 20_000

/** One line written to the server log, with its id, as a live `log` event carries it; see `parseLogLineId`. */
export interface LogLine {
  id: string
  line: string
}

/** What each event of the live event stream carries, by event name. */
export interface LiveEventData {
  /** The whole status, as `GET /api/status` answers it. */
  status: Status
  /** The latest download job, as `GET /api/download-jobs/latest` answers it: sent as the stream opens and at each change. */
  download_job: DownloadJobStatus
  /** Every download's progress, as `GET /api/downloads` answers it; sent while a download is on its way. */
  downloads: AllDownloadProgress
  /** One line written to the server log. Sent only to a stream that asks for `log`. */
  log: LogLine
  /**
   * Sent instead of the lines since the stream's last event id when they are not all kept on the server (or it named
   * none): read the log once. `id` names the newest line, so a client that already holds it reads nothing. Sent only
   * to a stream that asks for `log`.
   */
  log_reset: { id: string }
}

export type LiveEventName = keyof LiveEventData

/**
 * The events that carry a topic's whole state, sent as a stream opens and whenever it reads differently, rather than
 * pushed line by line as the log is. A new kind of state adds its name here and its payload to `LiveEventData`.
 */
export type LiveTopic = 'status' | 'download_job' | 'downloads'

/**
 * A log line id, `<epoch>.<number>` (the epoch itself reads `<process>.<seed>`), split into the epoch, which changes
 * whenever the server numbers its kept lines afresh, and the line's log sequence number within it. Null for anything
 * else, null included.
 */
export function parseLogLineId(id: string | null | undefined): { epoch: string; number: number } | null {
  const cut = id?.lastIndexOf('.') ?? -1
  if (!id || cut <= 0) return null
  const number = Number(id.slice(cut + 1))
  return Number.isInteger(number) ? { epoch: id.slice(0, cut), number } : null
}
