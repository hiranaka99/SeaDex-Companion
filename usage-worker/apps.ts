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

/** Every app, in the order the dashboard lists them; the first is the one it opens. */
export const USAGE_APPS: readonly UsageApp[] = [seadexCompanion]

/** Installs of SeaDex Companion report to `/v1/reports`, the address released before apps had their own. */
export const LEGACY_REPORT_APP = seadexCompanion.id

/** App IDs are part of report addresses: lowercase letters, digits and hyphens. */
export const APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/
