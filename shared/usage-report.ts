/**
 * The anonymous usage report: what an install sends once a day while **Send anonymous usage data** is on, and the
 * only shape the usage Worker stores. The server builds it with these rules. The Worker, in the usage-stats repository,
 * restates them, so a field added here is added there and deployed before a release sends it. Nothing here may
 * identify a person or reveal a library: no addresses, names, keys, titles or exact counts.
 */

import { DOWNLOAD_MODES, TRACKER_MODES } from './settings.js'

export const USAGE_REPORT_SCHEMA = 1
export const USAGE_ARCHES = ['x64', 'arm64', 'arm', 'other'] as const
export const USAGE_PLATFORMS = ['linux', 'win32', 'darwin', 'other'] as const
/** Library sizes are reported as a band, never as the number of titles. */
export const LIBRARY_SIZE_BANDS = ['0', '1-49', '50-199', '200-499', '500-999', '1000+'] as const
/** Additional instances are capped at 10, so a kind has at most 11 instances. */
export const MAX_INSTANCES_OF_KIND = 11

export type LibrarySizeBand = (typeof LIBRARY_SIZE_BANDS)[number]

export interface UsageReport {
  schema: typeof USAGE_REPORT_SCHEMA
  /** A random UUID made on first report and kept in `DATA_DIR`; turning reports off forgets it. */
  install_id: string
  /** The running app's version, which an in-app update can move ahead of the image's. */
  version: string
  /** The version of the Docker image, or of the source checkout when not run from the image. */
  image_version: string
  /** Started from the SeaDex Companion Docker image. */
  docker: boolean
  arch: (typeof USAGE_ARCHES)[number]
  platform: (typeof USAGE_PLATFORMS)[number]
  node_major: number
  /** How many titles the last finished scan found, as a band. */
  library_size: LibrarySizeBand
  /** Scannable Sonarr instances (address and API key saved). */
  sonarr_instances: number
  radarr_instances: number
  download_mode: (typeof DOWNLOAD_MODES)[number]
  tracker_mode: (typeof TRACKER_MODES)[number]
  /** Whether each integration or feature is set up or switched on. */
  qbittorrent: boolean
  sabnzbd: boolean
  prowlarr: boolean
  discord: boolean
  scan_schedule: boolean
  arr_tags: boolean
  unmonitor_best_owned: boolean
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** A release version such as `3.4.0` or `3.5.0-beta.1`. */
const VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/
const MAX_VERSION_LENGTH = 40

export const isInstallId = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value)

export function librarySizeBand(titles: number): LibrarySizeBand {
  if (titles < 1) return '0'
  if (titles < 50) return '1-49'
  if (titles < 200) return '50-199'
  if (titles < 500) return '200-499'
  if (titles < 1000) return '500-999'
  return '1000+'
}

export const usageArch = (arch: string): UsageReport['arch'] =>
  (USAGE_ARCHES as readonly string[]).includes(arch) ? (arch as UsageReport['arch']) : 'other'

export const usagePlatform = (platform: string): UsageReport['platform'] =>
  (USAGE_PLATFORMS as readonly string[]).includes(platform) ? (platform as UsageReport['platform']) : 'other'

type FieldCheck = (value: unknown) => boolean

const isBoolean: FieldCheck = value => typeof value === 'boolean'
const isVersion: FieldCheck = value =>
  typeof value === 'string' && value.length <= MAX_VERSION_LENGTH && VERSION_PATTERN.test(value)
const isCount =
  (max: number): FieldCheck =>
  value =>
    Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max
const isOneOf =
  (values: readonly string[]): FieldCheck =>
  value =>
    typeof value === 'string' && values.includes(value)

/** Every field a report carries and the rule its value follows; a report with any other field is refused. */
const FIELDS: Record<keyof UsageReport, FieldCheck> = {
  schema: value => value === USAGE_REPORT_SCHEMA,
  install_id: isInstallId,
  version: isVersion,
  image_version: isVersion,
  docker: isBoolean,
  arch: isOneOf(USAGE_ARCHES),
  platform: isOneOf(USAGE_PLATFORMS),
  node_major: isCount(999),
  library_size: isOneOf(LIBRARY_SIZE_BANDS),
  sonarr_instances: isCount(MAX_INSTANCES_OF_KIND),
  radarr_instances: isCount(MAX_INSTANCES_OF_KIND),
  download_mode: isOneOf(DOWNLOAD_MODES),
  tracker_mode: isOneOf(TRACKER_MODES),
  qbittorrent: isBoolean,
  sabnzbd: isBoolean,
  prowlarr: isBoolean,
  discord: isBoolean,
  scan_schedule: isBoolean,
  arr_tags: isBoolean,
  unmonitor_best_owned: isBoolean,
}

export const USAGE_REPORT_FIELDS = Object.keys(FIELDS) as (keyof UsageReport)[]

/** The report `value` stands for when it has exactly the report's fields, each valid; otherwise null. */
export function parseUsageReport(value: unknown): UsageReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== USAGE_REPORT_FIELDS.length) return null
  for (const key of keys) {
    const check = (FIELDS as Record<string, FieldCheck | undefined>)[key]
    if (!Object.hasOwn(FIELDS, key) || !check?.(record[key])) return null
  }
  return Object.fromEntries(USAGE_REPORT_FIELDS.map(key => [key, record[key]])) as unknown as UsageReport
}
