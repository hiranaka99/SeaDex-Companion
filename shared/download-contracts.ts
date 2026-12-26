import { rowKey } from './ids.js'
import type { UsenetProof, UsenetSource } from './usenet-contracts.js'

export type DownloadProtocol = 'torrent' | 'usenet'
export type DownloadMode = 'torrent_only' | 'usenet_only' | 'choose'
export type DownloadClient = 'qbittorrent' | 'sabnzbd'

export function modeAllowsProtocol(mode: DownloadMode, protocol: DownloadProtocol): boolean {
  return mode === 'choose' || (mode === 'torrent_only' ? protocol === 'torrent' : protocol === 'usenet')
}

export type DownloadPhase =
  | 'acceptance_unknown'
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'repairing'
  | 'unpacking'
  | 'post_processing'
  | 'seeding'
  | 'complete'
  | 'error'
  | 'missing'
  | 'unavailable'

export type ReviewKind = 'single' | 'bulk'

export interface DownloadSelectionRef {
  key: string
  release: number
}

export type ImportState = 'waiting' | 'pending' | 'blocked' | 'imported' | 'not_imported' | 'mismatch'

export interface DownloadImport {
  state: ImportState
  app: string
  message?: string
  completed_at?: string
}

/** The entry ID for the only upload without a copy, or one for each upload by its source ID. */
export type NzbChoice = string | Record<string, string>

export interface DownloadSelection extends DownloadSelectionRef {
  identity?: string
  protocol?: DownloadProtocol
  nzb?: NzbChoice
  whole_release?: boolean
  /** Files taken in place of the default cut of their episodes. */
  cuts?: string[]
}

export interface DownloadCapabilities {
  pause: boolean
  resume: boolean
  remove: boolean
  remove_files: boolean
}

export interface PlannedUnit {
  unit_id: string
  protocol: DownloadProtocol
  client: DownloadClient
  source_hash: string
  category: string
  status: 'new' | 'existing'
  existing_record_id?: string
  existing_native_id?: string
  existing_protocol?: DownloadProtocol
  existing_unbound?: boolean
  widens?: boolean
  whole_source: boolean
  scope_expanded: boolean
  size_bytes: number | null
  approximate: boolean
  provider?: UsenetSource
  proof?: UsenetProof
  nzb_name?: string
  known_extra_files?: string[]
  extra_file_count?: number
  scope_unknown?: boolean
  labels: string[]
  selections: DownloadSelectionRef[]
}

export interface PreflightBlocked {
  key: string
  release: number
  code:
    | 'protocol_required'
    | 'mode_conflict'
    | 'no_torrent'
    | 'private_no_match'
    | 'private_lookup_failed'
    | 'not_searched'
    | 'not_verified'
    | 'no_match'
    | 'processing'
    | 'incomplete'
    | 'lookup_failed'
    | 'usenet_unconfigured'
    | 'not_upgradable'
    | 'owned'
    | 'ignored'
    | 'invalid'
    | 'conflict'
    | 'acceptance_unknown'
    | 'client_unreachable'
    | 'other_address'
    | 'other_instance'
    | 'torrent_failed'
    | 'untracked_partial'
    | 'untracked_unreadable'
    | 'category_missing'
    | 'split_season'
    | 'episode_selection'
  reason: string
}

export interface DiskSpaceCheck {
  client: DownloadClient
  path: string | null
  label?: string
  categories: string[]
  required_bytes: number
  unknown_units: number
  free_bytes: number | null
  sufficient: boolean | null
  reason?: string
}

export interface DownloadPreflight {
  ok: true
  plan_id: string
  expires_in: number
  mode: DownloadMode
  selection_count: number
  units: PlannedUnit[]
  new_torrents: number
  new_nzbs: number
  existing_units: number
  blocked: PreflightBlocked[]
  requires_whole_ack: boolean
  requires_space_ack: boolean
  total_new_bytes: number
  unknown_bytes: number
  approximate_bytes: boolean
  disk_space: DiskSpaceCheck[]
}

export interface DownloadSubmission {
  plan_id: string
  acknowledge?: { whole_source?: boolean; disk_space?: boolean }
}

export interface DownloadReceipt {
  ok: boolean
  record_id: string
  native_id: string
  protocol: DownloadProtocol
  client: DownloadClient
  source_hash: string
  category: string
  covered?: boolean
  acceptance_unknown?: boolean
  error?: string
  failures?: DownloadUnitFailure[]
}

export interface DownloadUnitEntry {
  unit_id: string
  protocol: DownloadProtocol
  record_id?: string
  native_id?: string
  source_hash: string
  label: string
  selections: DownloadSelectionRef[]
}

export interface DownloadUnitFailure {
  unit_id?: string
  protocol: DownloadProtocol
  record_id?: string
  source_hash?: string
  label: string
  code: string
  error: string
  selections: DownloadSelectionRef[]
}

export interface DownloadJob {
  id: string
  finished: boolean
  pending: DownloadUnitEntry[]
  added: DownloadUnitEntry[]
  existing: DownloadUnitEntry[]
  failures: DownloadUnitFailure[]
  targets: DownloadSelection[]
}

export interface SubmissionRow extends DownloadSelectionRef {
  status: 'added' | 'existing' | 'partial' | 'failed' | 'pending'
  protocols: DownloadProtocol[]
}

export interface BulkSubmissionResult {
  ok: boolean
  count: number
  rows: SubmissionRow[]
  failures: DownloadUnitFailure[]
  error?: string
}

export function jobResult(job: Omit<DownloadJob, 'id'>): BulkSubmissionResult {
  interface Outcome extends DownloadSelectionRef {
    protocols: DownloadProtocol[]
    pending: boolean
    added: boolean
    existing: boolean
    failed: boolean
  }
  const outcomes = new Map<string, Outcome>()
  const merge = (
    entry: DownloadUnitEntry | DownloadUnitFailure,
    status: 'pending' | 'added' | 'existing' | 'failed',
  ) => {
    for (const selection of entry.selections) {
      const id = rowKey(selection)
      let outcome = outcomes.get(id)
      if (!outcome) {
        outcome = {
          key: selection.key,
          release: selection.release,
          protocols: [],
          pending: false,
          added: false,
          existing: false,
          failed: false,
        }
        outcomes.set(id, outcome)
      }
      if (!outcome.protocols.includes(entry.protocol)) outcome.protocols.push(entry.protocol)
      outcome[status] = true
    }
  }
  for (const unit of job.pending) merge(unit, 'pending')
  for (const unit of job.existing) merge(unit, 'existing')
  for (const unit of job.added) merge(unit, 'added')
  for (const failure of job.failures) merge(failure, 'failed')
  const rows: SubmissionRow[] = []
  let count = 0
  for (const outcome of outcomes.values()) {
    let status: SubmissionRow['status']
    if (outcome.pending) status = 'pending'
    else if (outcome.failed) status = outcome.added || outcome.existing ? 'partial' : 'failed'
    else if (outcome.added) status = 'added'
    else status = 'existing'
    if (status === 'added' || status === 'existing') count++
    rows.push({ key: outcome.key, release: outcome.release, protocols: outcome.protocols, status })
  }
  return { ok: count > 0, count, rows, failures: job.failures }
}

export interface DownloadJobStatus extends Omit<DownloadJob, 'id'> {
  id: string | null
  ok: boolean
}

export interface DownloadProgress {
  record_id: string
  protocol: DownloadProtocol
  client: DownloadClient
  source_hash: string
  source_alias?: string
  native_id: string
  phase: DownloadPhase
  state: string
  category: string
  labels: string[]
  title: string
  season: number | null
  part: string
  release_group: string
  tracker: string
  size: number
  associations: DownloadSelectionRef[]
  scope?: string[]
  progress: number
  downloaded: number
  total_size: number
  speed: number
  error?: string
  import?: DownloadImport
  capabilities: DownloadCapabilities
  updated_at: string
}

export interface AllDownloadProgress {
  ok: boolean
  downloads: Record<string, DownloadProgress>
  unavailable_clients?: DownloadClient[]
  revision?: string
}

export function revisionBefore(revision: string, other: string): boolean {
  const cut = revision.lastIndexOf(':')
  const otherCut = other.lastIndexOf(':')
  if (cut < 0 || revision.slice(0, cut) !== other.slice(0, otherCut)) return false
  const count = Number(revision.slice(cut + 1))
  const otherCount = Number(other.slice(otherCut + 1))
  return Number.isInteger(count) && Number.isInteger(otherCount) && count < otherCount
}

const CANCELABLE_PHASES: Partial<Record<DownloadPhase, true>> = {
  queued: true,
  downloading: true,
  paused: true,
  verifying: true,
  repairing: true,
  unpacking: true,
  post_processing: true,
  error: true,
  missing: true,
}

export const cancelablePhase = (phase: DownloadPhase): boolean => CANCELABLE_PHASES[phase] === true

const MOVING_PHASES: Partial<Record<DownloadPhase, true>> = {
  queued: true,
  downloading: true,
  verifying: true,
  repairing: true,
  unpacking: true,
  post_processing: true,
}

export const movingPhase = (phase: DownloadPhase): boolean => MOVING_PHASES[phase] === true

export const isCancelable = (view: Pick<DownloadProgress, 'phase' | 'capabilities'>): boolean =>
  cancelablePhase(view.phase) && view.capabilities.remove

export interface CancelableDownload {
  record_id: string
  protocol: DownloadProtocol
  client: DownloadClient
  native_id: string
  phase: DownloadPhase
  title: string
  season: number | null
  part: string
  release_group: string
  category: string
  associations: string[]
  size: number
  capabilities: DownloadCapabilities
}

export interface DownloadSpaceLocation {
  client: DownloadClient
  label: string
  free_bytes: number | null
  reason?: string
}

export interface CancelableDownloads {
  ok: boolean
  items: CancelableDownload[]
}

export interface DownloadControlResult {
  ok: true
  download: DownloadProgress | null
}

export interface DownloadCancelResult {
  ok: boolean
  removed: { record_id: string; client: DownloadClient }[]
  failures: { record_id: string; client: DownloadClient; label: string; error: string }[]
}
