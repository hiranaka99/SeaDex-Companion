import { HttpError } from './http-error.js'
import type { OwnedDownloadRecord } from './download-store.js'
import type { SourceFile } from './source-files.js'
import type { Release, ResultItem } from './types.js'
import type { PrivateSearchContext } from './private-sources.js'
import type { CopyIntent } from './usenet-copies.js'
import type {
  DiskSpaceCheck,
  DownloadCapabilities,
  DownloadClient,
  DownloadPhase,
  DownloadProtocol,
  DownloadSelectionRef,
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
  send: Send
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
  nzb?: string
}

export interface RowBlocks {
  add(row: DownloadSelectionRef, code: PreflightBlocked['code'], detail?: string | { reason: string }): void
  has(row: DownloadSelectionRef): boolean
}

export interface SourceOwnership {
  record?: OwnedDownloadRecord
  unresolved?: true
  unreachable?: true
}

export interface UnitPlanning {
  presence: ClientPresence
  ownership: (sourceId: string) => SourceOwnership
}

export interface UnitPlan<U extends SubmissionUnit = SubmissionUnit> {
  sources(row: UnitRow): string[]
  units(planning: UnitPlanning): Promise<U[]>
}

export interface UnitReview {
  blocks: RowBlocks
  intent: PlanIntent
  refresh?: boolean
}

export function existingFields(
  owned: OwnedDownloadRecord | undefined,
  client: Pick<DownloadClientAdapter, 'protocol' | 'endpointId'>,
): Pick<PlannedUnit, 'existing_record_id' | 'existing_native_id' | 'existing_unbound'> {
  if (!owned) return {}
  return {
    existing_record_id: owned.id,
    existing_native_id: owned.native_id,
    existing_unbound: owned.protocol !== client.protocol || owned.endpoint !== client.endpointId,
  }
}

export const unresolvedCode = (unreachable: boolean | undefined): PreflightBlocked['code'] =>
  unreachable ? 'client_unreachable' : 'acceptance_unknown'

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
  complete: boolean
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
