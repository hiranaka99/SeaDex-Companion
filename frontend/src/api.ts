import type {
  AllDownloadProgress,
  CancelableDownload,
  DownloadCancelResult,
  DownloadClient,
  DownloadControlResult,
  DownloadJobStatus,
  DownloadPreflight,
  DownloadProtocol,
  DownloadReceipt,
  DownloadSelection,
  DownloadSubmission,
  DownloadUnitFailure,
  ReviewKind,
} from '../../shared/download-contracts.js'

export { jobResult } from '../../shared/download-contracts.js'

export type {
  AllDownloadProgress,
  CancelableDownload,
  DownloadCancelResult,
  DownloadCapabilities,
  DownloadControlResult,
  DownloadJob,
  DownloadJobStatus,
  DownloadMode,
  DownloadPhase,
  DownloadPreflight,
  DownloadProgress,
  DownloadProtocol,
  DownloadReceipt,
  DownloadSubmission,
  DownloadUnitEntry,
  DownloadUnitFailure,
  DiskSpaceCheck,
  PlannedUnit,
  PreflightBlocked,
  SubmissionRow,
} from '../../shared/download-contracts.js'
import {
  SECRET_CONFIG_KEYS,
  type ArrScopeOptions,
  type ConfigUpdate,
  type IgnoreRuleChange,
  type ProwlarrCoverage,
  type ProwlarrSearchStatus,
  type ReleaseChangeRestore,
  type ReleaseChangeReview,
  type ResultsResponse,
  type SecretConfigKey,
  type TitleFiles,
} from '../../shared/contracts.js'
import type { ReviewedChange } from './release-changes.js'
import type { AuthState, Config, ScanHistoryEntry, ScannedDataInfo, Status } from './types.js'
import type { UpdateInfo, UpdateStatus } from '../../shared/update-contracts.js'

export const DOWNLOAD_ACTIONS = ['pause', 'resume', 'remove'] as const
export type DownloadAction = (typeof DOWNLOAD_ACTIONS)[number]

export type DownloadAcknowledge = NonNullable<DownloadSubmission['acknowledge']>

import { followDownloadJob, waitForDownloadJob, watchDownloadJob } from './bulk-job-store.js'
import { availabilityFingerprint } from './send-routes.js'
import { protocolClient } from './download-entry.js'
export { waitForDownloadJob, watchDownloadJob }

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
      else if (typeof j?.error?.message === 'string') {
        msg = j.error.message
        detail = j
      } else if (typeof j?.message === 'string') msg = j.message
    } catch {
      /* body was not JSON */
    }
    throw new SubmissionError(msg, detail, r.status)
  }
  return r.json()
}

/** HTTP failure whose JSON body may carry structured fields (e.g. acceptance_unknown). */
class SubmissionError extends Error {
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
  api<AuthState>('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })

export const login = (username: string, password: string) =>
  api<AuthState>('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })

export const logout = () => api<{ ok: boolean }>('/api/auth/logout', { method: 'POST' })

export const updateAccount = (username: string, currentPassword: string, newPassword: string) =>
  api<AuthState>('/api/auth/account', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, current_password: currentPassword, new_password: newPassword }),
  })

/** Which of these trackers Prowlarr has a private indexer for, and whether it has Usenet indexers. */
export const getProwlarrCoverage = (trackers: string[]) =>
  api<{ ok: boolean; coverage: ProwlarrCoverage }>(
    `/api/prowlarr/coverage?trackers=${encodeURIComponent(trackers.join(','))}`,
  ).then(response => response.coverage)

/** What a background search of the current library would cost, and what the latest one found. */
export const getProwlarrSearchStatus = () =>
  api<{ ok: boolean; status: ProwlarrSearchStatus }>('/api/prowlarr/search-status').then(response => response.status)

export const getConfig = () =>
  api<Config>('/api/config').then(config => {
    rememberAvailabilityConfig(config)
    lastDownloadClientFingerprint = downloadClientFingerprint(config)
    return config
  })

export const clearScannedData = () =>
  api<{ ok: boolean; cleared: { cacheEntries: number; results: number } }>('/api/scanned-data', { method: 'DELETE' })

export const getScannedDataInfo = () => api<{ ok: boolean } & ScannedDataInfo>('/api/scanned-data')

export const saveConfig = (cfg: ConfigUpdate) =>
  api<Config>('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg),
  }).then(config => {
    const secrets = changedSecrets(cfg)
    rememberAvailabilityConfig(
      config,
      USENET_AVAILABILITY_SECRETS.some(key => secrets.has(key)),
    )
    rememberDownloadClients(
      config,
      DOWNLOAD_CLIENT_SECRETS.some(key => secrets.has(key)),
    )
    return config
  })

/**
 * The secrets a save sets anew or clears. Either is a change even when the secret was configured before, which the
 * configuration read back cannot show.
 */
const changedSecrets = (update: ConfigUpdate): Set<SecretConfigKey> =>
  new Set([...SECRET_CONFIG_KEYS.filter(key => update[key]?.trim()), ...(update.clear_secrets ?? [])])
/** The secrets Usenet availability is looked up with. */
const USENET_AVAILABILITY_SECRETS = ['amenzb_key', 'sabnzbd_key', 'prowlarr_key'] as const

/** The settings download progress is read with: each download client's address and sign-in. */
const DOWNLOAD_CLIENT_SETTINGS = ['qbittorrent_url', 'qbittorrent_user', 'sabnzbd_url'] as const
const DOWNLOAD_CLIENT_SECRETS = ['qbittorrent_pass', 'sabnzbd_key'] as const
const downloadClientFingerprint = (config: Config): string =>
  JSON.stringify([
    ...DOWNLOAD_CLIENT_SETTINGS.map(key => config[key]),
    ...DOWNLOAD_CLIENT_SECRETS.map(key => config[`${key}_configured`]),
  ])
/** The download clients' fingerprint when the configuration was last read or saved. */
let lastDownloadClientFingerprint: string | null = null

/**
 * Reads download progress again after a save that changed a download client, so it shows what the clients now
 * hold. Other settings leave it to its own polling.
 */
function rememberDownloadClients(config: Config, credentialsChanged: boolean) {
  const fingerprint = downloadClientFingerprint(config)
  const changed = lastDownloadClientFingerprint !== fingerprint
  lastDownloadClientFingerprint = fingerprint
  if (changed || credentialsChanged) invalidateDownloadProgress()
}

/** `arr:<id>` addresses an additional Sonarr or Radarr instance. */
export type IntegrationService =
  'sonarr' | 'radarr' | 'qbittorrent' | 'discord' | 'sabnzbd' | 'animetosho' | 'amenzb' | 'prowlarr' | `arr:${string}`

/** Tags and root folders an instance offers for its library scope, read with the unsaved draft. */
export const getArrOptions = (service: IntegrationService, config: ConfigUpdate) =>
  api<{ ok: boolean } & ArrScopeOptions>('/api/arr/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service, config }),
  })

export const removeArrTags = () =>
  api<{ ok: boolean; removed: number }>('/api/arr-tags/remove', { method: 'POST' }, 120_000)

export const testConnection = (service: IntegrationService, config: ConfigUpdate) =>
  api<{ ok: boolean; message: string }>('/api/config/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service, config }),
  })

export const getStatus = () => api<Status>('/api/status')

export const checkForUpdates = () => api<UpdateInfo>('/api/update-check')

export const getUpdateStatus = () => api<UpdateStatus>('/api/update/status', {}, 5_000)

/** Downloads and verifies the update before answering; the server restarts afterwards. */
export const installUpdate = () =>
  api<{ ok: boolean; version: string; restarting: boolean }>('/api/update/install', { method: 'POST' }, 6 * 60_000)

export const getResults = () => api<ResultsResponse>('/api/results')

/**
 * A library title's file manifest. The browser revalidates it with its ETag, so a title asked for again at the same
 * results revision is answered from its cache.
 */
export const getTitleFiles = (libraryKey: string, signal?: AbortSignal) =>
  api<TitleFiles>(`/api/titles/${encodeURIComponent(libraryKey)}/files`, { signal })

export const getScanHistory = () => api<{ scans: ScanHistoryEntry[] }>('/api/history')

export const reviewReleaseChanges = (ids: string[]) =>
  api<ReleaseChangeReview>('/api/release-changes/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  })

/** Undoes a review; `key` is the release identity of the result each change belongs to. */
export const restoreReleaseChanges = (changes: readonly ReviewedChange[]) =>
  api<ReleaseChangeRestore>('/api/release-changes/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes }),
  })

export interface DownloadSpaceLocation {
  client: 'qbittorrent' | 'sabnzbd'
  label: string
  free_bytes: number | null
  reason?: string
}

/** Free space where the configured download clients store new downloads. */
export const getDownloadSpace = () => api<{ ok: boolean; locations: DownloadSpaceLocation[] }>('/api/download-space')

export interface AniListSearchResult {
  id: number
  title: string
  romaji: string | null
  year: number | null
  format: string | null
  episodes: number | null
  cover: string | null
}

/** Searches AniList for the manual-match dialog; aborting `signal` abandons the search. */
export const searchAniList = (query: string, signal?: AbortSignal) =>
  api<{ results: AniListSearchResult[] }>(`/api/anilist/search?q=${encodeURIComponent(query)}`, { signal })

export const setMappingOverride = (libraryKey: string, anilistId: number | null) =>
  api<{ ok: boolean; anilist_id: number | null }>('/api/mapping-overrides', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ library_key: libraryKey, anilist_id: anilistId }),
  })

export const setSeasonMappingOverride = (libraryKey: string, season: number, anilistIds: number[] | null) =>
  api<{ ok: boolean; season: number; anilist_ids: number[] | null }>('/api/mapping-overrides', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ library_key: libraryKey, season, anilist_ids: anilistIds }),
  })

export const setExclusion = (libraryKey: string, season: number | null, part: string, excluded: boolean) =>
  api<IgnoreRuleChange>('/api/exclusions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ library_key: libraryKey, season, part, excluded }),
  })

/** The latest `lines` lines of the server log, and the id of the newest, which the log event stream resumes after. */
export const getLogs = (lines = 500) =>
  api<{ lines: string[]; total: number; last_id: string }>(`/api/logs?lines=${lines}`)

/** Starts a scan of the whole library, or of the one title a library key names. */
export const startScan = (libraryKey?: string) =>
  api<{ ok: boolean; error?: string }>(
    '/api/scan',
    libraryKey === undefined
      ? { method: 'POST' }
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ library_key: libraryKey }),
        },
  )

export const cancelScan = () => api<{ ok: boolean; error?: string }>('/api/scan/cancel', { method: 'POST' })

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/** One review row: a result key and release index, with the identity the browser saw and, in `choose` mode, the protocol. */
export type SelectionInput = DownloadSelection

export type {
  UsenetAvailabilityResponse,
  UsenetAvailabilityResult,
  UsenetHashAvailability,
  UsenetUnitState,
} from '../../shared/usenet-contracts.js'
import type { UsenetAvailabilityRequest, UsenetAvailabilityResponse } from '../../shared/usenet-contracts.js'

let allDownloadProgressRequest: Promise<AllDownloadProgress> | null = null

/** Coalesce concurrent reads of the authoritative client snapshot. */
export const getAllDownloadProgress = (): Promise<AllDownloadProgress> => {
  if (!allDownloadProgressRequest) {
    const request = api<AllDownloadProgress>('/api/downloads').finally(() => {
      if (allDownloadProgressRequest === request) allDownloadProgressRequest = null
    })
    allDownloadProgressRequest = request
  }
  return allDownloadProgressRequest
}

export const DOWNLOAD_PROGRESS_INVALIDATED_EVENT = 'seadex:download-progress-invalidated'
export const invalidateDownloadProgress = () => {
  allDownloadProgressRequest = null
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(DOWNLOAD_PROGRESS_INVALIDATED_EVENT))
}

/** One Pause, Resume or Remove, answered with the download as it is now (null once removed). */
export const controlDownload = (record_id: string, action: DownloadAction, deleteFiles = false) =>
  api<DownloadControlResult>('/api/download_control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ record_id, action, delete_files: deleteFiles }),
  })

/**
 * The server's review of these selections, for release details (`single`, one release) or Bulk download (`bulk`). The
 * kind decides which releases the review accepts and what a Usenet check may cost, whatever the number of rows.
 */
export const preflightDownload = (
  selections: SelectionInput[],
  review: ReviewKind,
  refresh = false,
  signal?: AbortSignal,
) =>
  api<DownloadPreflight>(
    '/api/download_bulk/preflight',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selections, review, refresh: refresh || undefined }),
      signal,
    },
    null,
  )

/** Work an availability request starts or stops for some of its rows. An empty list is left out of the request. */
export type UsenetAvailabilityWork = Pick<UsenetAvailabilityRequest, 'search' | 'verify' | 'cancel_verify'>

const rowRefs = (rows: { key: string; release: number }[] | undefined) =>
  rows?.length ? rows.map(({ key, release }) => ({ key, release })) : undefined

export const usenetAvailability = (
  selections: SelectionInput[],
  refresh = false,
  signal?: AbortSignal,
  /**
   * `search`: rows to search Prowlarr for now, checking up to three NZBs each. `verify`: rows selected for
   * download, whose best candidate is checked. Every checked NZB counts toward an indexer's download limit.
   * `cancel_verify`: rows whose queued check is no longer wanted.
   */
  work: UsenetAvailabilityWork = {},
  init: Pick<RequestInit, 'keepalive'> = {},
) =>
  api<UsenetAvailabilityResponse>(
    '/api/usenet/availability',
    {
      ...init,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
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

/**
 * Tells the server that nobody waits for these checks any more. Nothing depends on the answer: a check that
 * already fetches its NZB finishes, and one still queued is dropped.
 */
export const cancelUsenetChecks = (rows: SelectionInput[]): void => {
  if (!rows.length) return
  const selections = rows.map(({ key, release, identity }) => ({ key, release, identity }))
  // `keepalive` lets the request outlive a page that is being closed.
  void usenetAvailability(selections, false, undefined, { cancel_verify: selections }, { keepalive: true }).catch(
    () => {},
  )
}

let usenetAvailabilityRevision = 0
const usenetAvailabilitySubscribers = new Set<() => void>()
export const getUsenetAvailabilityRevision = () => usenetAvailabilityRevision
export const subscribeUsenetAvailability = (listener: () => void) => {
  usenetAvailabilitySubscribers.add(listener)
  return () => {
    usenetAvailabilitySubscribers.delete(listener)
  }
}
export const invalidateUsenetAvailability = () => {
  usenetAvailabilityRevision += 1
  for (const listener of usenetAvailabilitySubscribers) listener()
}

let usenetConfigScope: string | null = null
function rememberAvailabilityConfig(config: Config, credentialsChanged = false) {
  const scope = availabilityFingerprint(config)
  const changed = usenetConfigScope !== null && usenetConfigScope !== scope
  usenetConfigScope = scope
  if (changed || credentialsChanged) invalidateUsenetAvailability()
}

/**
 * How a single send ended: the client took the release, refused it with a reason, or was asked but never confirmed
 * (`acceptance_unknown`), in which case that client must be checked before the release is sent again.
 */
export type SendOutcome =
  | { kind: 'sent'; client: DownloadClient }
  | { kind: 'rejected'; reason: string }
  | { kind: 'acceptance_unknown'; client: DownloadClient; reason?: string }
  /** The reviewed plan expired or was already used, so nothing was submitted; a fresh review can send again. */
  | { kind: 'expired'; reason: string }

/** Whether a receipt, or the body of a refused send, says the client was asked but did not confirm. */
const acceptanceUnknown = (body: Partial<DownloadReceipt> | Record<string, unknown>) =>
  body.acceptance_unknown === true ||
  (Array.isArray(body.failures) &&
    body.failures.some(failure => (failure as Partial<DownloadUnitFailure> | null)?.code === 'acceptance_unknown'))

/** One-shot send of a reviewed single-release plan. Awaits the full client mutation. */
export async function sendDownload(
  plan_id: string,
  protocol: DownloadProtocol,
  acknowledge?: DownloadAcknowledge,
): Promise<SendOutcome> {
  let receipt: DownloadReceipt
  try {
    receipt = await api<DownloadReceipt>(
      '/api/download',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan_id, acknowledge }),
      },
      120_000,
    )
  } catch (error) {
    if (!(error instanceof SubmissionError)) throw error
    if (error.status === 410) return { kind: 'expired', reason: error.message }
    if (!error.detail || !acceptanceUnknown(error.detail)) return { kind: 'rejected', reason: error.message }
    const named = error.detail.client
    const client = named === 'sabnzbd' || named === 'qbittorrent' ? named : protocolClient(protocol)
    return { kind: 'acceptance_unknown', client, reason: error.message }
  }
  if (acceptanceUnknown(receipt)) return { kind: 'acceptance_unknown', client: receipt.client }
  if (!receipt.ok) return { kind: 'rejected', reason: receipt.error || 'The download client rejected the submission' }
  return { kind: 'sent', client: receipt.client }
}

/** Background submission of a reviewed plan. */
export const startDownloadJob = (plan_id: string, acknowledge?: DownloadAcknowledge) =>
  api<{ ok: true; job_id: string }>(
    '/api/download-jobs',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_id, acknowledge }),
    },
    60_000,
  )

export const getDownloadJobStatus = (id?: string) =>
  api<DownloadJobStatus>(`/api/download-jobs/${id ? encodeURIComponent(id) : 'latest'}`)

export const getCancelableDownloads = () =>
  api<{ ok: boolean; items: CancelableDownload[]; error?: string }>('/api/downloads/cancelable')

export const cancelDownloads = (record_ids: string[], removeFiles: boolean) =>
  api<DownloadCancelResult>(
    '/api/downloads/cancel',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record_ids, remove_files: removeFiles }),
    },
    120_000,
  )

/** Resume/await observation of a running bulk job by id. */
export const followJob = followDownloadJob
