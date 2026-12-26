import type { TrackerMode } from './contracts.js'
import type { DownloadMode } from './download-contracts.js'

export const USAGE_REPORT_SCHEMA = 1
const USAGE_ARCHES = ['x64', 'arm64', 'arm', 'other'] as const
const USAGE_PLATFORMS = ['linux', 'win32', 'darwin', 'other'] as const

type LibrarySizeBand = '0' | '1-49' | '50-199' | '200-499' | '500-999' | '1000+'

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
  download_mode: DownloadMode
  tracker_mode: TrackerMode
  qbittorrent: boolean
  sabnzbd: boolean
  prowlarr: boolean
  discord: boolean
  scan_schedule: boolean
  arr_tags: boolean
  unmonitor_best_owned: boolean
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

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
