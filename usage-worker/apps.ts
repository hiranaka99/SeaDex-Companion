/**
 * The apps whose installs report to the usage Worker. Each app says how its reports are checked and how the
 * dashboard names its fields; the Worker and the dashboard know nothing else about any app. A new app gets an entry
 * here, and its reports go to `/v1/<id>/reports`.
 */
import { LIBRARY_SIZE_BANDS, MAX_INSTANCES_OF_KIND, parseUsageReport } from '../shared/usage-report.js'

/** A report the Worker accepted: the install it came from, the version it runs, and every other field. */
export interface AcceptedReport {
  installId: string
  version: string
  details: Record<string, unknown>
}

/** How the dashboard shows one field of an app's reports. */
export interface FieldDisplay {
  key: string
  label: string
  /**
   * `category`: installs counted by value, one bar each. `flag`: a feature that is on or off, shown as the share of
   * installs with it on, with the app's other flags in one list.
   */
  kind: 'category' | 'flag'
  /** Values with a natural order (sizes, counts), listed in this order instead of by count. */
  order?: readonly string[]
  /** Names for values that are codes, such as `win32`. */
  values?: Readonly<Record<string, string>>
}

export interface UsageApp {
  id: string
  name: string
  /** The report `value` stands for, or null when it is not one of this app's reports. */
  parse(value: unknown): AcceptedReport | null
  fields: readonly FieldDisplay[]
}

const counts = (max: number): string[] => Array.from({ length: max + 1 }, (_, count) => String(count))

const seadexCompanion: UsageApp = {
  id: 'seadex-companion',
  name: 'SeaDex Companion',
  parse(value) {
    const report = parseUsageReport(value)
    if (!report) return null
    const { install_id: installId, ...details } = report
    return { installId, version: report.version, details }
  },
  fields: [
    { key: 'version', label: 'App version', kind: 'category' },
    { key: 'image_version', label: 'Image version', kind: 'category' },
    {
      key: 'docker',
      label: 'Installed from',
      kind: 'category',
      values: { true: 'Docker image', false: 'Source' },
    },
    { key: 'library_size', label: 'Library size (titles)', kind: 'category', order: LIBRARY_SIZE_BANDS },
    { key: 'sonarr_instances', label: 'Sonarr instances', kind: 'category', order: counts(MAX_INSTANCES_OF_KIND) },
    { key: 'radarr_instances', label: 'Radarr instances', kind: 'category', order: counts(MAX_INSTANCES_OF_KIND) },
    {
      key: 'download_mode',
      label: 'Download method',
      kind: 'category',
      values: { torrent_only: 'Torrents only', usenet_only: 'Usenet only', choose: 'Choose per download' },
    },
    {
      key: 'tracker_mode',
      label: 'Tracker mode',
      kind: 'category',
      values: { public: 'Public trackers', private: 'Private trackers', reachable: 'Reachable through Prowlarr' },
    },
    { key: 'arch', label: 'CPU architecture', kind: 'category' },
    {
      key: 'platform',
      label: 'Operating system',
      kind: 'category',
      values: { linux: 'Linux', win32: 'Windows', darwin: 'macOS', other: 'Other' },
    },
    { key: 'node_major', label: 'Node.js', kind: 'category' },
    { key: 'qbittorrent', label: 'qBittorrent', kind: 'flag' },
    { key: 'sabnzbd', label: 'SABnzbd', kind: 'flag' },
    { key: 'prowlarr', label: 'Prowlarr', kind: 'flag' },
    { key: 'discord', label: 'Discord notifications', kind: 'flag' },
    { key: 'scan_schedule', label: 'Scan schedule', kind: 'flag' },
    { key: 'arr_tags', label: 'Status tags', kind: 'flag' },
    { key: 'unmonitor_best_owned', label: 'Unmonitor Best owned', kind: 'flag' },
  ],
}

/**
 * H-Tosho's report, checked with the rules of its `server/src/contracts/usageReport.ts` (schema 1). That contract
 * lives in the H-Tosho repository, so it is restated here. Keep the two in step: a field H-Tosho adds is accepted
 * here, and deployed, before a release sends it.
 */
const HTOSHO_SIZE_BANDS = ['0', '1-49', '50-199', '200-499', '500-999', '1000+'] as const
const HTOSHO_FOLLOW_BANDS = ['0', '1-9', '10-49', '50-199', '200+'] as const
const HTOSHO_MAX_MAPPINGS = 10
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const releaseVersion = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/
const isReleaseVersion = (value: unknown) =>
  typeof value === 'string' && value.length <= 40 && releaseVersion.test(value)
const isBoolean = (value: unknown) => typeof value === 'boolean'
const isCount = (max: number) => (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
const isOneOf = (values: readonly string[]) => (value: unknown) => typeof value === 'string' && values.includes(value)

const HTOSHO_FIELDS: ReadonlyMap<string, (value: unknown) => boolean> = new Map(
  Object.entries({
    schema: (value: unknown) => value === 1,
    install_id: (value: unknown) => typeof value === 'string' && uuidV4.test(value),
    version: isReleaseVersion,
    install_mode: isOneOf(['docker', 'git', 'standalone', 'development']),
    image_version: (value: unknown) => value === 'none' || isReleaseVersion(value),
    arch: isOneOf(['x64', 'arm64', 'arm', 'other']),
    platform: isOneOf(['linux', 'win32', 'darwin', 'other']),
    node_major: isCount(999),
    kavita: isBoolean,
    anilist: isBoolean,
    mangadex: isBoolean,
    myanimelist: isBoolean,
    matched_series: isOneOf(HTOSHO_SIZE_BANDS),
    auto_scan: isBoolean,
    match_refresh: isBoolean,
    library_path_mappings: isCount(HTOSHO_MAX_MAPPINGS),
    download_folder: isBoolean,
    download_format: isOneOf(['cbz', 'folder']),
    downloaded_galleries: isOneOf(HTOSHO_SIZE_BANDS),
    hitomi: isBoolean,
    nhentai: isBoolean,
    ehentai: isBoolean,
    ehentai_account: isOneOf(['none', 'e-hentai', 'exhentai']),
    nhentai_api_key: isBoolean,
    followed_searches: isOneOf(HTOSHO_FOLLOW_BANDS),
    better_edition_search: isBoolean,
    protected_fields: isBoolean,
    discord: isBoolean,
    cover_history: isBoolean,
    update_checks: isBoolean,
  }),
)

/** Every field of H-Tosho's report, in the order the Worker checks them. */
export const HTOSHO_REPORT_FIELDS: readonly string[] = [...HTOSHO_FIELDS.keys()]

const hTosho: UsageApp = {
  id: 'h-tosho',
  name: 'H-Tosho',
  parse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = Object.fromEntries(Object.entries(value))
    const keys = Object.keys(record)
    if (keys.length !== HTOSHO_FIELDS.size) return null
    if (!keys.every(key => HTOSHO_FIELDS.get(key)?.(record[key]) === true)) return null
    const { install_id: installId, ...details } = record
    return { installId: String(installId), version: String(record.version), details }
  },
  fields: [
    { key: 'version', label: 'App version', kind: 'category' },
    {
      key: 'install_mode',
      label: 'Installed as',
      kind: 'category',
      values: { docker: 'Docker', git: 'Git checkout', standalone: 'Standalone build', development: 'Development' },
    },
    { key: 'image_version', label: 'Image version', kind: 'category', values: { none: 'Not Docker' } },
    { key: 'arch', label: 'CPU architecture', kind: 'category' },
    {
      key: 'platform',
      label: 'Operating system',
      kind: 'category',
      values: { linux: 'Linux', win32: 'Windows', darwin: 'macOS', other: 'Other' },
    },
    { key: 'node_major', label: 'Node.js', kind: 'category' },
    { key: 'matched_series', label: 'Matched series', kind: 'category', order: HTOSHO_SIZE_BANDS },
    { key: 'downloaded_galleries', label: 'Downloaded galleries', kind: 'category', order: HTOSHO_SIZE_BANDS },
    { key: 'followed_searches', label: 'Followed searches', kind: 'category', order: HTOSHO_FOLLOW_BANDS },
    {
      key: 'library_path_mappings',
      label: 'Library Path Mappings (10 = 10 or more)',
      kind: 'category',
      order: counts(HTOSHO_MAX_MAPPINGS),
    },
    {
      key: 'download_format',
      label: 'Download format',
      kind: 'category',
      values: { cbz: 'CBZ archive', folder: 'Image folder' },
    },
    {
      key: 'ehentai_account',
      label: 'E-Hentai account',
      kind: 'category',
      values: { none: 'None', 'e-hentai': 'E-Hentai', exhentai: 'ExHentai' },
    },
    { key: 'kavita', label: 'Kavita connected', kind: 'flag' },
    { key: 'anilist', label: 'AniList', kind: 'flag' },
    { key: 'mangadex', label: 'MangaDex', kind: 'flag' },
    { key: 'myanimelist', label: 'MyAnimeList', kind: 'flag' },
    { key: 'auto_scan', label: 'Scheduled new-series scan', kind: 'flag' },
    { key: 'match_refresh', label: 'Scheduled match refresh', kind: 'flag' },
    { key: 'download_folder', label: 'Download folder set', kind: 'flag' },
    { key: 'hitomi', label: 'Hitomi used', kind: 'flag' },
    { key: 'nhentai', label: 'nHentai used', kind: 'flag' },
    { key: 'ehentai', label: 'E-Hentai used', kind: 'flag' },
    { key: 'nhentai_api_key', label: 'nHentai API key', kind: 'flag' },
    { key: 'better_edition_search', label: 'Better Edition Search (last 30 days)', kind: 'flag' },
    { key: 'protected_fields', label: 'Protected Fields', kind: 'flag' },
    { key: 'discord', label: 'Discord notifications', kind: 'flag' },
    { key: 'cover_history', label: 'Cover history', kind: 'flag' },
    { key: 'update_checks', label: 'Automatic update checks', kind: 'flag' },
  ],
}

/** Every app, in the order the dashboard lists them; the first is the one it opens. */
export const USAGE_APPS: readonly UsageApp[] = [seadexCompanion, hTosho]

/** Installs of SeaDex Companion report to `/v1/reports`, the address released before apps had their own. */
export const LEGACY_REPORT_APP = seadexCompanion.id

/** App IDs are part of report addresses: lowercase letters, digits and hyphens. */
export const APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/
