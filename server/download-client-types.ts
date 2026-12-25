import { HttpError } from './http-error.js'
import type { OwnedDownloadRecord } from './download-store.js'
import type { SourceFile } from './source-files.js'
import type { Release, ResultItem } from './types.js'
import type { PrivateSearchContext } from './private-sources.js'
import type { SendCheck, SendSource } from './tracked-downloads.js'
import type { CopyIntent } from './usenet-copies.js'
import type {
  DiskSpaceCheck,
  DownloadCapabilities,
  DownloadClient,
  DownloadPhase,
  DownloadProtocol,
  DownloadSelectionRef,
  NzbChoice,
  PlannedUnit,
  PreflightBlocked,
} from '../shared/download-contracts.js'

export const CLIENT_FOR_PROTOCOL: Record<DownloadProtocol, DownloadClient> = {
  torrent: 'qbittorrent',
  usenet: 'sabnzbd',
}

export interface DownloadSpaceLocation {
  client: DownloadClient
  label: string
  free_bytes: number | null
  reason?: string
}

export class OwnershipError extends HttpError {
  constructor(message: string, status = 409) {
    super(status, message, { ok: false })
  }
}

export interface SubmissionUnit<Send = unknown> extends PlannedUnit {
  requiresAck: boolean
  /**
   * Identity of the release behind the unit, when it differs from `source_hash`: a private-tracker torrent and
   * its Usenet copy are the same source, so one review must not send both.
   */
  sourceAlias?: string
  whole_release?: true
  links?: DownloadSelectionRef[]
  /** The files an NZB carries beyond the ones its selections take, or null when its file list is unknown. */
  extraFiles?: readonly string[] | null
  send: Send
}

const EXTRA_FILE_LIMIT = 10

export function extraFileFields(
  extraFiles: readonly string[] | null,
): Pick<SubmissionUnit, 'extraFiles' | 'scope_expanded' | 'known_extra_files' | 'extra_file_count' | 'requiresAck'> {
  const expanded = !extraFiles || extraFiles.length > 0
  return {
    extraFiles,
    scope_expanded: expanded,
    ...(extraFiles?.length
      ? { known_extra_files: extraFiles.slice(0, EXTRA_FILE_LIMIT), extra_file_count: extraFiles.length }
      : {}),
    requiresAck: expanded,
  }
}

export interface TorrentSend {
  requestedPaths: string[]
  widen?: { addPaths: string[] }
  torrentFile?: Uint8Array
}

export interface UsenetSend {
  entryId?: string
  sourceFiles?: SourceFile[]
}

export type TorrentUnit = SubmissionUnit<TorrentSend> & { protocol: 'torrent' }
export type UsenetUnit = SubmissionUnit<UsenetSend> & { protocol: 'usenet' }

export type PlanIntent = Extract<CopyIntent, 'single_review' | 'bulk_review' | 'acceptance'>

export interface UnitRow extends DownloadSelectionRef {
  source: Release
  result: ResultItem
  category: string
  label: string
  search: PrivateSearchContext
  nzb?: NzbChoice
}

export interface RowBlocks {
  add(row: DownloadSelectionRef, code: PreflightBlocked['code'], detail?: string | { reason: string }): void
  has(row: DownloadSelectionRef): boolean
}

export interface UnitPlanning {
  presence: ClientPresence
  check: (source: SendSource, row: UnitRow) => SendCheck
}

export interface UnitPlan<U extends SubmissionUnit = SubmissionUnit> {
  sources(row: UnitRow): SendSource[]
  units(planning: UnitPlanning): Promise<U[]>
}

export interface UnitReview {
  blocks: RowBlocks
  intent: PlanIntent
  refresh?: boolean
}

/** A download that answers a send. One the app does not track, a torrent the user added, has no record ID. */
export type CoveringDownload = Pick<
  OwnedDownloadRecord,
  'protocol' | 'native_id' | 'endpoint' | 'scope' | 'entry_id'
> & {
  id?: string
}

export function existingFields(
  download: CoveringDownload | undefined,
  client: Pick<DownloadClientAdapter, 'protocol' | 'endpointId'>,
): Pick<PlannedUnit, 'existing_record_id' | 'existing_native_id' | 'existing_protocol' | 'existing_unbound'> {
  if (!download) return {}
  return {
    ...(download.id ? { existing_record_id: download.id } : {}),
    existing_native_id: download.native_id,
    existing_protocol: download.protocol,
    existing_unbound: download.protocol !== client.protocol || download.endpoint !== client.endpointId,
  }
}

export interface LiveJob {
  phase: DownloadPhase
  state: string
  progress: number
  downloaded: number
  total_size: number
  speed: number
  capabilities: DownloadCapabilities
  active: boolean
  name?: string
  error?: string
}

export interface JobRemoval {
  nativeId: string
  removeFiles: boolean
  job: LiveJob
}

export type RemovalOutcome = { ok: true } | { ok: false; error: unknown }

export interface ClientSnapshot {
  jobs: Map<string, LiveJob>
  complete: boolean
}

export interface ClientPresence {
  ids: Set<string>
  /** Those of `ids` the client reports as failed. */
  failed: Set<string>
  complete: boolean
}

export const failedJobs = (jobs: ReadonlyMap<string, LiveJob>): Set<string> =>
  new Set([...jobs].filter(([, job]) => job.phase === 'error').map(([id]) => id))

export interface SelectableFile {
  name: string
  on: boolean
}

export interface SubmissionOwnership {
  accepted(nativeIds: string[]): void
  forgotten(): void
}

export interface DownloadClientAdapter<U extends SubmissionUnit = SubmissionUnit> {
  readonly protocol: DownloadProtocol
  readonly client: DownloadClient
  readonly label: string
  readonly jobNoun: string
  readonly endpointId: string
  readonly nativeIdIsSourceHash: boolean
  readonly notControllable: string
  read(records: OwnedDownloadRecord[]): Promise<ClientSnapshot>
  readActive?(records: OwnedDownloadRecord[]): Promise<ClientSnapshot>
  presence(records: OwnedDownloadRecord[], sources: string[]): Promise<ClientPresence>
  /** Null when the client cannot say yet, as for a magnet still fetching its metadata. */
  fileSelection?(nativeId: string): Promise<SelectableFile[] | null>
  planUnits(rows: UnitRow[], review: UnitReview): Promise<UnitPlan<U>>
  recordFields(unit: U): { scope?: string[]; entry_id?: string }
  submit(unit: U, ownership: SubmissionOwnership): Promise<string>
  ambiguity(error: unknown): string | null
  control(nativeId: string, action: 'pause' | 'resume'): Promise<LiveJob | void>
  remove(nativeId: string, removeFiles: boolean, job: LiveJob | undefined): Promise<void>
  removeMany?(removals: JobRemoval[]): Promise<RemovalOutcome[]>
  diskChecks(units: U[], presence: ClientPresence): Promise<DiskSpaceCheck[]>
  freeSpace(categories: string[]): Promise<DownloadSpaceLocation[]>
  unknownCategories?(categories: string[]): Promise<string[] | null>
  adoptUnconfirmed?(records: readonly OwnedDownloadRecord[]): Promise<boolean>
  forgotten?(recordId: string): void
}

export type DownloadClients = Record<DownloadProtocol, DownloadClientAdapter>

const ESTIMATE_HEADROOM_FACTOR = 2
const ESTIMATE_HEADROOM_BYTES = 5 * 1024 ** 3

export function spaceVerdict(
  free: number | null,
  required: number,
  approximateUnits: number,
  unsizedUnits: number,
): boolean | null {
  if (free === null) return null
  if (required > free) return false
  if (unsizedUnits) return null
  if (approximateUnits) return free >= required * ESTIMATE_HEADROOM_FACTOR + ESTIMATE_HEADROOM_BYTES ? true : null
  return true
}

export function unitSizing(units: SubmissionUnit[]): { required: number; uncertain: number; unsized: number } {
  return {
    required: units.reduce((sum, unit) => sum + (unit.size_bytes || 0), 0),
    uncertain: units.filter(unit => unit.size_bytes === null || unit.approximate).length,
    unsized: units.filter(unit => unit.size_bytes === null).length,
  }
}
