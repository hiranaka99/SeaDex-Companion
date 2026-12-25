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

export type ResultItem = LibraryResult
export type Release = LibraryRelease

export type Config = PublicConfig & { prowlarr_coverage?: ProwlarrCoverage }
export type TabId = 'anime' | 'history' | 'config' | 'log'

export interface LibraryFilterRequest {
  statusFilter: '' | StatusKind
}

export interface CardTitle {
  title: string
  source: string
  arr_url: string | null
  seasons: ResultItem[]
}

export interface GroupedCard {
  key: string
  title: string
  arr: string
  source: string
  image: string | null
  banner: string | null
  url: string | null
  notes: string | null
  anilist_id: number | string | null
  arr_url: string | null
  seasons: ResultItem[]
  titles: CardTitle[]
  titleStatus: TitleStatus
}
