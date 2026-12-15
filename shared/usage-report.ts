import { DOWNLOAD_MODES, TRACKER_MODES } from './settings.js'

export const USAGE_REPORT_SCHEMA = 1
export const USAGE_ARCHES = ['x64', 'arm64', 'arm', 'other'] as const
export const USAGE_PLATFORMS = ['linux', 'win32', 'darwin', 'other'] as const
export const LIBRARY_SIZE_BANDS = ['0', '1-49', '50-199', '200-499', '500-999', '1000+'] as const
export const MAX_INSTANCES_OF_KIND = 11

export type LibrarySizeBand = (typeof LIBRARY_SIZE_BANDS)[number]

export interface UsageReport {
  schema: typeof USAGE_REPORT_SCHEMA
  install_id: string
  version: string
  image_version: string
  docker: boolean
  arch: (typeof USAGE_ARCHES)[number]
  platform: (typeof USAGE_PLATFORMS)[number]
  node_major: number
  library_size: LibrarySizeBand
  sonarr_instances: number
  radarr_instances: number
  download_mode: (typeof DOWNLOAD_MODES)[number]
  tracker_mode: (typeof TRACKER_MODES)[number]
  qbittorrent: boolean
  sabnzbd: boolean
  prowlarr: boolean
  discord: boolean
  scan_schedule: boolean
  arr_tags: boolean
  unmonitor_best_owned: boolean
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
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
