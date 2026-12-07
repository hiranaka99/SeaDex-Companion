export type {
  AuthState,
  ScanHistoryChange,
  ScanHistoryEntry,
  ScannedDataInfo,
  ScanSchedule,
  Status,
} from '../../shared/contracts.js'
import type { LibraryRelease, LibraryResult, ProwlarrCoverage, PublicConfig } from '../../shared/contracts.js'
import type { StatusKind, TitleStatus } from '../../shared/season-status.js'

/**
 * A season result as the browser holds it: the library results' slim view (`LibraryResult`), never the server's full
 * result. Its releases name only their season scope's files; Release details read complete file lists from the
 * title's manifest (`title-files.ts`).
 */
export type ResultItem = LibraryResult
/** A listed release as the library results carry it (`LibraryRelease`). */
export type Release = LibraryRelease

/** Settings as the browser holds them; the library adds what Prowlarr's indexers cover once Prowlarr answers. */
export type Config = PublicConfig & { prowlarr_coverage?: ProwlarrCoverage }
export type TabId = 'anime' | 'history' | 'config' | 'log'

/** A request from another page to open the library with one status filter applied. */
export interface LibraryFilterRequest {
  /** Library status filter, e.g. "upgrade" or "best"; empty for none. */
  statusFilter: '' | StatusKind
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
  titleStatus: TitleStatus
}
