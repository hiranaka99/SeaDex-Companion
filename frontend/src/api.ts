import type {
  AllDownloadProgress,
  CancelableDownloads,
  DownloadCancelResult,
  DownloadClient,
  DownloadControlResult,
  DownloadJobStatus,
  DownloadPreflight,
  DownloadProtocol,
  DownloadReceipt,
  DownloadSelection,
  DownloadSpaceLocation,
  DownloadSubmission,
  ReviewKind,
} from '../../shared/download-contracts.js'

export type {
  AllDownloadProgress,
  CancelableDownload,
  DiskSpaceCheck,
  DownloadCancelResult,
  DownloadControlResult,
  DownloadJobStatus,
  DownloadPhase,
  DownloadPreflight,
  DownloadProgress,
  DownloadProtocol,
  DownloadSpaceLocation,
} from '../../shared/download-contracts.js'
export type { AniListSearchResult } from '../../shared/contracts.js'
import {
  SECRET_CONFIG_KEYS,
  type AniListSearchResult,
  type ArrScopeOptions,
  type ConfigUpdate,
  type IgnoreKind,
  type ProwlarrCoverage,
  type ResultsMutation,
  type ResultsResponse,
  type SecretConfigKey,
  type TitleFiles,
} from '../../shared/contracts.js'
import type { ReviewedChange } from './release-changes.js'
import type { AuthState, Config, ScanHistoryEntry, ScannedDataInfo, Status } from './types.js'
import type { UpdateInfo, UpdateStatus } from '../../shared/update-contracts.js'

export type DownloadAction = 'pause' | 'resume' | 'remove' | 'stop_tracking'

export type DownloadAcknowledge = NonNullable<DownloadSubmission['acknowledge']>

import type { IntegrationService } from './config-services.js'
import { protocolClient } from './download-entry.js'
import { listeners } from './listeners.js'
import { availabilityFingerprint } from './send-routes.js'

export const AUTH_REQUIRED_EVENT = 'seadex:authentication-required'

async function api<T = unknown>(path: string, opts: RequestInit = {}, timeoutMs: number | null = 30_000): Promise<T> {
  const timeout = timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs)
  const signal = timeout ? (opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout) : opts.signal
  const r = await fetch(path, { ...opts, signal })
  if (!r.ok) {
    if (r.status === 401 && !path.startsWith('/api/auth/')) {
      window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT))
    }
    let msg = `Request failed (${r.status})`
    let detail: Record<string, unknown> | null = null
    try {
      const j = await r.json()
      if (j && typeof j === 'object') detail = j
      if (typeof j?.error === 'string') msg = j.error
    } catch {
      /* body was not JSON */
    }
    throw new SubmissionError(msg, detail, r.status)
  }
  return r.json()
}

/** The server refuses a change whose request does not say JSON, also one without a body. */
const change = (method: 'POST' | 'DELETE'): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
})

const post = (body: unknown): RequestInit & { body: string } => ({ ...change('POST'), body: JSON.stringify(body) })

export const reviewExpired = (error: unknown): boolean => error instanceof SubmissionError && error.status === 410

export const jobForgotten = (error: unknown): boolean => error instanceof SubmissionError && error.status === 404

export class SubmissionError extends Error {
  readonly status: number
  readonly detail: Record<string, unknown> | null
  constructor(message: string, detail: Record<string, unknown> | null, status = 500) {
    super(message)
    this.name = 'SubmissionError'
    this.detail = detail
    this.status = status
  }
}

export const getAuthStatus = () => api<AuthState>('/api/auth/status')

export const setupAuth = (username: string, password: string) =>
  api<AuthState>('/api/auth/setup', post({ username, password }))

export const login = (username: string, password: string) =>
  api<AuthState>('/api/auth/login', post({ username, password }))

export const logout = () => api<{ ok: boolean }>('/api/auth/logout', change('POST'))

export const updateAccount = (username: string, currentPassword: string, newPassword: string) =>
  api<AuthState>('/api/auth/account', post({ username, current_password: currentPassword, new_password: newPassword }))

export const getProwlarrCoverage = (trackers: string[]) =>
  api<{ ok: boolean; coverage: ProwlarrCoverage }>(
    `/api/prowlarr/coverage?trackers=${encodeURIComponent(trackers.join(','))}`,
  ).then(response => response.coverage)

export const getConfig = () =>
  api<Config>('/api/config').then(config => {
    rememberAvailabilityConfig(config)
    return config
  })

export const clearScannedData = () =>
  api<{ ok: boolean; cleared: { cacheEntries: number; results: number } }>('/api/scanned-data', change('DELETE'))

export const getScannedDataInfo = () => api<{ ok: boolean } & ScannedDataInfo>('/api/scanned-data')

export const saveConfig = (cfg: ConfigUpdate) =>
  api<Config>('/api/config', post(cfg)).then(config => {
    const secrets = changedSecrets(cfg)
    rememberAvailabilityConfig(
      config,
      USENET_AVAILABILITY_SECRETS.some(key => secrets.has(key)),
    )
    return config
  })

/**
 * The secrets a save sets anew or clears. Either is a change even when the secret was configured before, which the
 * configuration read back cannot show.
 */
const changedSecrets = (update: ConfigUpdate): Set<SecretConfigKey> =>
  new Set([...SECRET_CONFIG_KEYS.filter(key => update[key]?.trim()), ...(update.clear_secrets ?? [])])
const USENET_AVAILABILITY_SECRETS = ['amenzb_key', 'sabnzbd_key', 'prowlarr_key'] as const

const DOWNLOAD_CLIENT_SETTINGS = ['qbittorrent_url', 'qbittorrent_user', 'sabnzbd_url'] as const
const DOWNLOAD_CLIENT_SECRETS = ['qbittorrent_pass', 'sabnzbd_key'] as const
const downloadClientFingerprint = (config: Config): string =>
  JSON.stringify([
    ...DOWNLOAD_CLIENT_SETTINGS.map(key => config[key]),
    ...DOWNLOAD_CLIENT_SECRETS.map(key => config[`${key}_configured`]),
  ])

export const downloadClientsChanged = (before: Config | null, saved: Config, update: ConfigUpdate): boolean => {
  const secrets = changedSecrets(update)
  return (
    before === null ||
    downloadClientFingerprint(before) !== downloadClientFingerprint(saved) ||
    DOWNLOAD_CLIENT_SECRETS.some(key => secrets.has(key))
  )
}

export const getArrOptions = (service: IntegrationService, config: ConfigUpdate) =>
  api<{ ok: boolean } & ArrScopeOptions>('/api/arr/options', post({ service, config }))

export const removeArrTags = () =>
  api<{ ok: boolean; removed: number }>('/api/arr-tags/remove', change('POST'), 120_000)

export const testConnection = (service: IntegrationService, config: ConfigUpdate) =>
  api<{ ok: boolean; message: string }>('/api/config/test', post({ service, config }))

export const getStatus = () => api<Status>('/api/status')

export const checkForUpdates = () => api<UpdateInfo>('/api/update-check')

export const getUpdateStatus = () => api<UpdateStatus>('/api/update/status', {}, 5_000)

export const installUpdate = (attempt: string) =>
  api<{ ok: boolean; version: string; restarting: boolean }>(
    `/api/update/install?attempt=${encodeURIComponent(attempt)}`,
    change('POST'),
    6 * 60_000,
  )

/** Every refusal of the server names its reason; an answer without one comes from a proxy in between. */
export const refusedByServer = (error: unknown): error is SubmissionError =>
  error instanceof SubmissionError && typeof error.detail?.error === 'string'

export const getResults = () => api<ResultsResponse>('/api/results')

export const getTitleFiles = (libraryKey: string, signal?: AbortSignal) =>
  api<TitleFiles>(`/api/titles/${encodeURIComponent(libraryKey)}/files`, { signal })

export const getScanHistory = () => api<{ scans: ScanHistoryEntry[] }>('/api/history')

export const reviewReleaseChanges = (ids: string[]) =>
  api<ResultsMutation>('/api/release-changes/review', post({ ids }))

export const restoreReleaseChanges = (changes: readonly ReviewedChange[]) =>
  api<ResultsMutation>('/api/release-changes/restore', post({ changes }))

export const getDownloadSpace = () => api<{ ok: boolean; locations: DownloadSpaceLocation[] }>('/api/download-space')

export const searchAniList = (query: string, signal?: AbortSignal) =>
  api<{ results: AniListSearchResult[] }>(`/api/anilist/search?q=${encodeURIComponent(query)}`, { signal })

export const setMappingOverride = (libraryKey: string, anilistId: number | null) =>
  api<{ ok: boolean; anilist_id: number | null }>(
    '/api/mapping-overrides',
    post({ library_key: libraryKey, anilist_id: anilistId }),
  )

export const setSeasonMappingOverride = (libraryKey: string, season: number, anilistIds: number[] | null) =>
  api<{ ok: boolean; season: number; anilist_ids: number[] | null }>(
    '/api/mapping-overrides',
    post({ library_key: libraryKey, season, anilist_ids: anilistIds }),
  )

export const setExclusion = (
  libraryKey: string,
  season: number | null,
  part: string,
  excluded: boolean,
  kind?: IgnoreKind,
) =>
  api<ResultsMutation>(
    '/api/exclusions',
    post({ library_key: libraryKey, season, part, excluded, ...(kind ? { kind } : {}) }),
  )

export const getLogs = (lines = 500) =>
  api<{ lines: string[]; total: number; last_id: string }>(`/api/logs?lines=${lines}`)

export const startScan = (libraryKey?: string) =>
  api<{ ok: boolean; error?: string }>(
    '/api/scan',
    libraryKey === undefined ? change('POST') : post({ library_key: libraryKey }),
  )

export const cancelScan = () => api<{ ok: boolean; error?: string }>('/api/scan/cancel', change('POST'))

export type SelectionInput = DownloadSelection

export type { UsenetAvailabilityResponse, UsenetAvailabilityResult } from '../../shared/usenet-contracts.js'
import type { UsenetAvailabilityRequest, UsenetAvailabilityResponse } from '../../shared/usenet-contracts.js'

export const getAllDownloadProgress = () => api<AllDownloadProgress>('/api/downloads')

export const controlDownload = (record_id: string, action: DownloadAction, deleteFiles = false) =>
  api<DownloadControlResult>('/api/download_control', post({ record_id, action, delete_files: deleteFiles }))

export const preflightDownload = (
  selections: SelectionInput[],
  review: ReviewKind,
  refresh = false,
  signal?: AbortSignal,
) =>
  api<DownloadPreflight>(
    '/api/download_bulk/preflight',
    {
      ...post({ selections, review, refresh: refresh || undefined }),
      signal,
    },
    null,
  )

export type UsenetAvailabilityWork = Pick<UsenetAvailabilityRequest, 'search' | 'verify' | 'cancel_verify'>

const rowRefs = (rows: { key: string; release: number }[] | undefined) =>
  rows?.length ? rows.map(({ key, release }) => ({ key, release })) : undefined

export const usenetAvailability = (
  selections: SelectionInput[],
  refresh = false,
  signal?: AbortSignal,
  work: UsenetAvailabilityWork = {},
) =>
  api<UsenetAvailabilityResponse>(
    '/api/usenet/availability',
    {
      ...post({
        selections,
        refresh: refresh || undefined,
        search: rowRefs(work.search),
        verify: rowRefs(work.verify),
        cancel_verify: rowRefs(work.cancel_verify),
      }),
      signal,
    },
    null,
  )

const KEEPALIVE_BYTES = 60_000

export const cancelUsenetChecks = (rows: SelectionInput[]): void => {
  if (!rows.length) return
  const request = post({ cancel_verify: rowRefs(rows) })
  // `keepalive` lets the request outlive a page that is being closed, but browsers refuse one once the bodies of all
  // such requests under way pass 64 KiB. The rows' identities list every file name, so they are left out.
  const keepalive = new TextEncoder().encode(request.body).length < KEEPALIVE_BYTES
  void api('/api/usenet/availability', { ...request, keepalive }, null).catch(() => {})
}

let usenetAvailabilityRevision = 0
const availabilityListeners = listeners()
export const getUsenetAvailabilityRevision = () => usenetAvailabilityRevision
export const subscribeUsenetAvailability = availabilityListeners.subscribe
export const invalidateUsenetAvailability = () => {
  usenetAvailabilityRevision += 1
  availabilityListeners.notify()
}

let usenetConfigScope: string | null = null
function rememberAvailabilityConfig(config: Config, credentialsChanged = false) {
  const scope = availabilityFingerprint(config)
  const changed = usenetConfigScope !== null && usenetConfigScope !== scope
  usenetConfigScope = scope
  if (changed || credentialsChanged) invalidateUsenetAvailability()
}

/**
 * `acceptance_unknown`: the client was asked but never confirmed, so it must be checked before the release is sent
 * again.
 */
export type SendOutcome =
  | { kind: 'sent'; client: DownloadClient }
  | { kind: 'covered'; client: DownloadClient }
  | { kind: 'rejected'; reason: string }
  | { kind: 'acceptance_unknown'; client: DownloadClient; reason: string }
  | { kind: 'expired'; reason: string }

export async function sendDownload(
  plan_id: string,
  protocol: DownloadProtocol,
  acknowledge?: DownloadAcknowledge,
): Promise<SendOutcome> {
  try {
    const receipt = await api<DownloadReceipt>('/api/download', post({ plan_id, acknowledge }), 120_000)
    return { kind: receipt.covered ? 'covered' : 'sent', client: receipt.client }
  } catch (error) {
    if (!(error instanceof SubmissionError)) throw error
    if (reviewExpired(error)) return { kind: 'expired', reason: error.message }
    if (!error.detail?.acceptance_unknown) return { kind: 'rejected', reason: error.message }
    return { kind: 'acceptance_unknown', client: protocolClient(protocol), reason: error.message }
  }
}

export const startDownloadJob = (plan_id: string, acknowledge?: DownloadAcknowledge) =>
  api<{ ok: true; job_id: string }>('/api/download-jobs', post({ plan_id, acknowledge }), 60_000)

export const getDownloadJobStatus = (id?: string) =>
  api<DownloadJobStatus>(`/api/download-jobs/${id ? encodeURIComponent(id) : 'latest'}`)

export const getCancelableDownloads = () => api<CancelableDownloads>('/api/downloads/cancelable')

export const cancelDownloads = (record_ids: string[], removeFiles: boolean) =>
  api<DownloadCancelResult>('/api/downloads/cancel', post({ record_ids, remove_files: removeFiles }), 120_000)
