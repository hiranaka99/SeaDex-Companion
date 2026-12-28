// Public Usenet availability contract. These types never carry provider
// credentials or authenticated URLs; the server resolves everything from its
// own validated configuration and owned records.

import type { Config } from './contracts.js'

export type UsenetProvider = 'animetosho' | 'amenzb'

export const HASH_INDEXER_CONFIG_KEYS = {
  animetosho: ['animetosho_enabled', 'animetosho_url'],
  amenzb: ['amenzb_enabled', 'amenzb_url', 'amenzb_key'],
} as const satisfies Record<UsenetProvider, readonly (keyof Config)[]>

export const PROWLARR_CONNECTION_KEYS = [
  'prowlarr_enabled',
  'prowlarr_url',
  'prowlarr_key',
] as const satisfies readonly (keyof Config)[]
export type UsenetSource = UsenetProvider | 'prowlarr'

export type UsenetUnitState =
  | 'not_checked'
  | 'unverified'
  | 'available'
  | 'no_match'
  | 'processing'
  | 'incomplete'
  | 'unsupported_hash'
  | 'not_configured'
  | 'lookup_failed'

export type UsenetProof = 'exact' | 'near_exact' | 'probable' | 'size_only' | 'unverified'

export type UsenetFailureCode =
  'network' | 'timeout' | 'invalid_response' | 'unauthorized' | 'rate_limited' | 'server' | 'invalid_config'

export interface UsenetCandidate {
  entry_id: string
  title: string
  indexer: string
  size?: number
  info_url?: string
  files_matched: number
  names_matched: number
  files_expected: number
  sizes_known: boolean
  unavailable?: string
  checked: boolean
  proof?: UsenetProof
  posted_at?: string
  files?: number
  rejected?: boolean
}

export interface UsenetHashAvailability {
  hash: string
  state: UsenetUnitState
  provider?: UsenetSource
  entry_id?: string
  title?: string
  total_bytes?: number
  files_known?: boolean
  file_count?: number
  file_names?: string[]
  error_code?: UsenetFailureCode
  proof?: UsenetProof
  candidate_count?: number
  candidates?: UsenetCandidate[]
  error?: string
  providers_checked?: UsenetSource[]
  providers_failed?: UsenetSource[]
  checked_at?: string
  stale?: boolean
  refreshing?: boolean
  refresh_error?: string
}

/** What Prowlarr answered without finding anything is no longer fresh, so a check searches again. */
export const searchExpired = (copy: UsenetHashAvailability): boolean =>
  copy.provider === 'prowlarr' &&
  (copy.state === 'no_match' || copy.state === 'lookup_failed') &&
  copy.stale === true &&
  !copy.candidate_count &&
  !copy.refresh_error

export interface UsenetAvailabilityResult {
  key: string
  release: number
  identity: string
  hashes: UsenetHashAvailability[]
  aggregate: UsenetUnitState
  search?: 'prowlarr'
  fallback?: 'prowlarr'
  checked_at: string
  stale: boolean
  refreshing: boolean
  refresh_error?: string
}

export interface UsenetAvailabilityRequest {
  /** May be left out of a request that only names `cancel_verify` rows. */
  selections?: { key: string; release: number; identity?: string }[]
  refresh?: boolean
  search?: { key: string; release: number }[]
  verify?: { key: string; release: number }[]
  cancel_verify?: { key: string; release: number }[]
}

export interface ProwlarrIndexerUsage {
  indexer: string
  fetches_left: number | null
  next_fetch_seconds?: number
  paused_seconds?: number
}

export interface UsenetAvailabilityResponse {
  ok: boolean
  config_generation: number
  results: UsenetAvailabilityResult[]
  prowlarr_usage?: ProwlarrIndexerUsage[]
}
