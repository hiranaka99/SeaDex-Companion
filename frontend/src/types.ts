export type {
  AuthState,
  Release,
  ResultItem,
  ScanHistoryChange,
  ScanHistoryEntry,
  ScannedDataInfo,
  ScanSchedule,
  Status,
} from '../../shared/contracts.js'
import type { ProwlarrCoverage, PublicConfig, ResultItem } from '../../shared/contracts.js'
import type { StatusKind, TitleStatus } from '../../shared/season-status.js'

/** Settings as the browser holds them; the library adds what Prowlarr's indexers cover once Prowlarr answers. */
export type Config = PublicConfig & { prowlarr_coverage?: ProwlarrCoverage }
/** A title's status kind, as the card, the library filter and its sections tell titles apart. */
export type CardStatus = StatusKind

export type TabId = 'anime' | 'history' | 'config' | 'log'

/** A request from another page to open the library with one status filter applied. */
export interface LibraryFilterRequest {
  /** Library status filter, e.g. "upgrade" or "best"; empty for none. */
  status: '' | CardStatus
}

export interface GroupedCard {
  /** Identity of the card: stable across scans and distinct per library instance. */
  key: string
  title: string
  arr: string
  /** Name of the Sonarr or Radarr instance the title belongs to. */
  source: string
  image: string | null
  banner: string | null
  url: string | null
  notes: string | null
  anilist_id: number | string | null
  arr_url: string | null
  seasons: ResultItem[]
  /** How the library describes the title, from the statuses of its seasons. */
  status: TitleStatus
}
