import type { Config } from './types.js'
import type {
  AllDownloadProgress,
  CancelableDownloads,
  DownloadCancelResult,
  DownloadCapabilities,
  DownloadClient,
  DownloadControlResult,
  DownloadImport,
  DownloadProgress,
} from '../shared/download-contracts.js'
import { cancelablePhase, movingPhase } from '../shared/download-contracts.js'
import type { ActiveDownloads } from '../shared/contracts.js'
import { cancelableDownloads } from '../shared/cancelable-downloads.js'
import { arrInstances, parseLibraryKey } from '../shared/arr-instances.js'
import {
  beginLedgerBatch,
  downloadRecords,
  downloadRows,
  findDownloadRecord,
  finishedRevision,
  ledgerRevision,
  markDownloadRemoved,
  setDownloadNative,
  setDownloadPhase,
  type LedgerBatch,
  type OwnedDownloadRecord,
} from './download-store.js'
import {
  OwnershipError,
  type ClientSnapshot,
  type DownloadClientAdapter,
  type DownloadClients,
  type JobRemoval,
  type LiveJob,
  type RemovalOutcome,
} from './download-client-types.js'
import { currentGeneration } from './config-generation.js'
import { currentResults } from './current-results.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'

export { OwnershipError }

/** The saved facts about a record, before anything a client says about it. */
function baseProgress(record: OwnedDownloadRecord): DownloadProgress {
  return {
    record_id: record.id,
    protocol: record.protocol,
    client: record.client,
    source_hash: record.source_hash,
    ...(record.source_alias ? { source_alias: record.source_alias } : {}),
    native_id: record.native_id,
    phase: record.last_phase || 'unavailable',
    state: '',
    category: record.category,
    labels: record.labels,
    title: record.card?.title || record.labels[0] || record.source_hash,
    season: record.card?.season ?? null,
    part: record.card?.part || '',
    release_group: record.card?.release_group || '',
    tracker: record.card?.tracker || '',
    size: record.card?.size || 0,
    associations: [...downloadRows(record.id)],
    ...(record.scope ? { scope: [...record.scope] } : {}),
    progress: 0,
    downloaded: 0,
    total_size: 0,
    speed: 0,
    capabilities: { pause: false, resume: false, remove: false, remove_files: false },
    updated_at: record.updated_at,
  }
}

const IMPORT_ATTENTION_MS = 14 * 24 * 60 * 60_000

/** Import follow-through of a record, naming the Sonarr or Radarr instance that should import it. */
function importView(config: Config, record: OwnedDownloadRecord): DownloadImport | undefined {
  if (!record.import) return undefined
  // An import nobody resolved for two weeks is no longer checked by scans, so it stops asking for attention.
  const since = Date.parse(record.import.completed_at || record.import.since)
  if (
    record.import.state !== 'waiting' &&
    record.import.state !== 'imported' &&
    Number.isFinite(since) &&
    Date.now() - since > IMPORT_ATTENTION_MS
  )
    return undefined
  const target = parseLibraryKey(record.library?.[0]?.key || '')
  const app = target
    ? arrInstances(config).find(instance => instance.id === target.instanceId)?.name || target.arr
    : 'Sonarr or Radarr'
  return {
    state: record.import.state,
    app,
    ...(record.import.message ? { message: record.import.message } : {}),
    ...(record.import.completed_at ? { completed_at: record.import.completed_at } : {}),
  }
}

/** Unconfirmed submissions can only be removed from tracking; the client itself is never touched. */
const UNCONFIRMED_CAPABILITIES: DownloadCapabilities = {
  pause: false,
  resume: false,
  remove: true,
  remove_files: false,
}

function unconfirmedView(record: OwnedDownloadRecord, client: DownloadClientAdapter): DownloadProgress {
  return {
    ...baseProgress(record),
    phase: 'acceptance_unknown',
    error: `Submission status unknown. Check ${client.label} before retrying.`,
    capabilities: { ...UNCONFIRMED_CAPABILITIES },
  }
}

function unboundView(record: OwnedDownloadRecord, client: DownloadClientAdapter): DownloadProgress {
  return {
    ...baseProgress(record),
    phase: 'unavailable',
    state: 'unbound',
    error: `Saved from a different ${client.label} URL; controls are disabled until it is restored.`,
  }
}

function absentView(
  record: OwnedDownloadRecord,
  client: DownloadClientAdapter,
  readComplete: boolean,
): DownloadProgress {
  const view = baseProgress(record)
  // Only a fresh complete read can establish absence and expose ledger-only removal.
  if (!readComplete)
    return {
      ...view,
      phase: record.last_phase || 'unavailable',
      error: `${client.label} could not be reached; showing the last known state.`,
    }
  return {
    ...view,
    phase: 'missing',
    error: `This ${client.jobNoun} is no longer in ${client.label}.`,
    capabilities: { ...view.capabilities, remove: true },
  }
}

/**
 * A finished download the client no longer holds. Sonarr and Radarr remove what they imported, and people
 * clear torrents after a manual import, so this is the normal end of a download rather than a problem.
 * Only the tracking entry can be cleared; whether the files reached the library is told by the import state.
 */
function handedOffView(record: OwnedDownloadRecord): DownloadProgress {
  const view = baseProgress(record)
  return {
    ...view,
    phase: 'complete',
    state: 'removed',
    progress: 1,
    downloaded: view.size,
    total_size: view.size,
    capabilities: { ...view.capabilities, remove: true },
  }
}

/** True once a client read saw the download finish, or its import follow-through started. */
function hasFinished(record: OwnedDownloadRecord): boolean {
  return (
    record.last_phase === 'complete' ||
    record.last_phase === 'seeding' ||
    Boolean(record.import && record.import.state !== 'waiting')
  )
}

/** A finished download that left the client needs no more tracking once its import is settled or never followed. */
function nothingLeftToFollow(config: Config, record: OwnedDownloadRecord): boolean {
  return !record.import || record.import.state === 'imported' || !importView(config, record)
}

function liveView(record: OwnedDownloadRecord, job: LiveJob): DownloadProgress {
  const view: DownloadProgress = {
    ...baseProgress(record),
    phase: job.phase,
    state: job.state,
    progress: job.progress,
    downloaded: job.downloaded,
    total_size: job.total_size,
    speed: job.speed,
    capabilities: job.capabilities,
  }
  if (job.name && !view.title.startsWith('usenet:')) view.title = job.name
  if (job.error) view.error = job.error
  if (view.total_size && !view.size) view.size = view.total_size
  return view
}

/** The view with its import follow-through, read from the record as saved now. */
function withImport(config: Config, view: DownloadProgress): DownloadProgress {
  const tracked = findDownloadRecord(view.record_id)
  const state = tracked && importView(config, tracked)
  if (state) view.import = state
  return view
}

/** An accepted download is given time to appear in the client before an absence is treated as meaningful. */
const UNOBSERVED_GRACE_MS = 10 * 60_000

/** True for an accepted record that no client read has ever confirmed and that is past the grace period. */
function isStaleUnobserved(record: OwnedDownloadRecord): boolean {
  if (record.last_phase || record.state !== 'accepted') return false
  const added = Date.parse(record.added_at)
  return Number.isFinite(added) && Date.now() - added > UNOBSERVED_GRACE_MS
}

/**
 * The downloads still on their way, read from the ledger alone so a status poll never asks the clients. A sent
 * download no read has seen yet counts while it is given time to appear; after that only a read can tell.
 */
export function activeDownloads(): ActiveDownloads {
  let count = 0
  for (const record of downloadRecords())
    if (record.last_phase ? movingPhase(record.last_phase) : record.state === 'accepted' && !isStaleUnobserved(record))
      count++
  return { count, revision: ledgerRevision(), finished: finishedRevision() }
}

interface ProgressRead {
  progress: AllDownloadProgress
  /** Live client jobs by record ID, for the controls that follow a read. */
  live: Map<string, LiveJob>
}

/** What one client read says about that client's records. */
interface ClientRead {
  downloads: Record<string, DownloadProgress>
  live: Map<string, LiveJob>
  complete: boolean
}

/**
 * Reads one client once and projects each of its records onto the progress view. The phase changes and
 * hand-offs it sees are staged on the pass's ledger batch.
 */
async function readClient(
  config: Config,
  client: DownloadClientAdapter,
  records: readonly OwnedDownloadRecord[],
  batch: LedgerBatch,
  queueOnly: boolean,
): Promise<ClientRead> {
  const downloads: Record<string, DownloadProgress> = {}
  const live = new Map<string, LiveJob>()
  if (await client.adoptUnconfirmed?.(records)) records = records.map(record => findDownloadRecord(record.id) || record)
  const isBound = (record: OwnedDownloadRecord) =>
    Boolean(record.endpoint && record.endpoint === client.endpointId && record.native_id)
  const bound = records.filter(isBound)
  let clientState: ClientSnapshot = { jobs: new Map(), complete: true }
  if (bound.length) {
    try {
      clientState = queueOnly && client.readActive ? await client.readActive(bound) : await client.read(bound)
    } catch (error) {
      clientState = { jobs: new Map(), complete: false }
      log('WARNING', `${client.label} progress read failed: ${errorMessage(error)}`)
    }
  }
  // Records bound to another endpoint are reported and never controlled.
  for (const record of records) {
    if (!isBound(record))
      downloads[record.id] =
        record.state === 'acceptance_unknown' && !record.native_id
          ? unconfirmedView(record, client)
          : unboundView(record, client)
  }
  let retired = 0
  let handedOff = 0
  for (let record of bound) {
    const unconfirmed = record.state === 'acceptance_unknown'
    if (unconfirmed && client.nativeIdIsSourceHash && clientState.jobs.has(record.source_hash))
      record = setDownloadNative(record.id, [record.source_hash]) || record
    if (record.state === 'acceptance_unknown') {
      downloads[record.id] = unconfirmedView(record, client)
      continue
    }
    const job = clientState.jobs.get(record.native_id)
    if (job) {
      downloads[record.id] = liveView(record, job)
      live.set(record.id, job)
      batch.setPhase(record.id, job.phase)
    } else if (queueOnly) {
      // Only the working queue was read: the job may have moved on, so nothing is concluded from its absence.
      downloads[record.id] = clientState.complete
        ? { ...baseProgress(record), error: client.notControllable }
        : absentView(record, client, false)
    } else if (clientState.complete && hasFinished(record)) {
      // Removed after finishing, usually by Sonarr or Radarr once imported. The client and the files are untouched.
      if (nothingLeftToFollow(config, record)) {
        batch.markRemoved(record.id)
        handedOff++
      } else downloads[record.id] = handedOffView(record)
    } else if (clientState.complete && client.nativeIdIsSourceHash && isStaleUnobserved(record)) {
      // Carried over from the pre-ledger torrent list, or sent long ago: the client never held it while we watched,
      // so there is nothing to warn about. Only our tracking entry is dropped; the client and its files are untouched.
      batch.markRemoved(record.id)
      retired++
    } else downloads[record.id] = absentView(record, client, clientState.complete)
  }
  if (handedOff)
    log(
      'INFO',
      `Stopped tracking ${handedOff} finished ${client.jobNoun}(s) that left ${client.label}; the client was not changed`,
    )
  if (retired)
    log(
      'INFO',
      `Stopped tracking ${retired} ${client.jobNoun}(s) that were never seen in ${client.label}; the client was not changed`,
    )
  return { downloads, live, complete: clientState.complete }
}

/**
 * Record-keyed live state for every app-owned acquisition. Reads each configured
 * client once per call, all of them at once, and reports them in client order
 * (torrents first) whichever answers first; endpoint-mismatched records are reported
 * unbound and are never controlled, and failed reads preserve the persisted last-known phase.
 * The phase changes and hand-offs of the pass are written to the ledger together, once.
 * `queueOnly` reads only the clients holding these records, and only their working queues
 * where a client can read those alone, for the pause and resume that apply there.
 */
async function readDownloadProgress(
  config: Config,
  records: readonly OwnedDownloadRecord[],
  clients: DownloadClients,
  { queueOnly = false }: { queueOnly?: boolean } = {},
): Promise<ProgressRead> {
  const downloads: Record<string, DownloadProgress> = {}
  const live = new Map<string, LiveJob>()
  const unavailable: DownloadClient[] = []
  const batch = beginLedgerBatch()
  const reads = await Promise.all(
    Object.values(clients)
      .map(client => ({ client, own: records.filter(record => record.protocol === client.protocol) }))
      .filter(({ own }) => !queueOnly || own.length)
      .map(async ({ client, own }) => ({ client, read: await readClient(config, client, own, batch, queueOnly) })),
  )
  for (const { client, read } of reads) {
    Object.assign(downloads, read.downloads)
    for (const [recordId, job] of read.live) live.set(recordId, job)
    if (!read.complete && !queueOnly) unavailable.push(client.client)
  }
  batch.commit()
  // Read last, so a download seen finishing in this pass already reports that it awaits import.
  for (const view of Object.values(downloads)) withImport(config, view)
  return {
    progress: { ok: true, downloads, ...(unavailable.length ? { unavailable_clients: unavailable } : {}) },
    live,
  }
}

/** Every download's progress, with the ledger revision the read left behind. */
export async function collectDownloadProgress(config: Config, clients: DownloadClients): Promise<AllDownloadProgress> {
  const { progress } = await readDownloadProgress(config, downloadRecords(), clients)
  return { ...progress, revision: ledgerRevision() }
}

export async function listCancelable(config: Config, clients: DownloadClients): Promise<CancelableDownloads> {
  const progress = await collectDownloadProgress(config, clients)
  return { ok: true, items: cancelableDownloads(Object.values(progress.downloads), currentResults().results) }
}

/** Throws when the download cannot be removed in the state the fresh read found it in. */
function assertRemovable(record: OwnedDownloadRecord, view: DownloadProgress): void {
  if (record.state === 'acceptance_unknown')
    throw new OwnershipError('Submission status is unknown; check the download client before removing this record.')
  if (!view.capabilities.remove)
    throw new OwnershipError(view.error || 'This download cannot be removed in its current state.')
}

/**
 * Removes jobs from one client, all at once when it can, else one at a time. Reports how each removal ended,
 * in order, and never rejects.
 */
async function removeJobs(client: DownloadClientAdapter, removals: JobRemoval[]): Promise<RemovalOutcome[]> {
  if (!removals.length) return []
  if (client.removeMany) {
    try {
      return await client.removeMany(removals)
    } catch (error) {
      return removals.map(() => ({ ok: false, error }))
    }
  }
  const outcomes: RemovalOutcome[] = []
  for (const { nativeId, removeFiles, job } of removals) {
    try {
      await client.remove(nativeId, removeFiles, job)
      outcomes.push({ ok: true })
    } catch (error) {
      outcomes.push({ ok: false, error })
    }
  }
  return outcomes
}

/** One download to remove: its record, the fresh view that found it removable, and its client job if one is held. */
interface Removal {
  record: OwnedDownloadRecord
  view: DownloadProgress
  job: LiveJob | undefined
}

/**
 * Removes downloads from their clients and then from the ledger. Each client removes its jobs together
 * (`removeJobs`), the clients at the same time; a download the client no longer holds only leaves the ledger, and
 * its files are untouched. The removals the clients confirmed are written to the ledger together, once. Reports how
 * each removal ended, in order: when that write fails, each one is a failure and its record stays active.
 */
async function removeDownloads(
  clients: DownloadClients,
  removals: readonly Removal[],
  removeFiles: boolean,
): Promise<RemovalOutcome[]> {
  const outcomes: RemovalOutcome[] = removals.map(() => ({ ok: true }))
  const byClient = new Map<DownloadClientAdapter, { indexes: number[]; jobs: JobRemoval[] }>()
  removals.forEach(({ record, view, job }, index) => {
    if (!job) return
    const client = clients[record.protocol]
    const group = byClient.get(client) || { indexes: [], jobs: [] }
    group.indexes.push(index)
    group.jobs.push({ nativeId: record.native_id, removeFiles: removeFiles && view.capabilities.remove_files, job })
    byClient.set(client, group)
  })
  try {
    await Promise.all(
      [...byClient].map(async ([client, { indexes, jobs }]) => {
        const answered = await removeJobs(client, jobs)
        indexes.forEach((index, at) => {
          outcomes[index] = answered[at] ?? {
            ok: false,
            error: new Error(`${client.label} did not report this removal.`),
          }
        })
      }),
    )
    const batch = beginLedgerBatch()
    removals.forEach(({ record }, index) => {
      if (outcomes[index].ok) batch.markRemoved(record.id)
    })
    try {
      batch.commit()
    } catch (cause) {
      const error = new Error(`Removed from the client, but the removal could not be saved: ${errorMessage(cause)}`, {
        cause,
      })
      outcomes.forEach((outcome, index) => {
        if (outcome.ok) outcomes[index] = { ok: false, error }
      })
    }
  } finally {
    // A read taken while the clients removed, or before this write, still showed the records as active.
    invalidateProgressSnapshot()
  }
  return outcomes
}

/** A download a bulk cancellation reports on: refused, or removed once its client removal settles. */
interface Cancellation {
  view: DownloadProgress
  /** Set when the download is removed; its client job, if the client still holds one, is removed first. */
  record?: OwnedDownloadRecord
  error?: string
}

/**
 * Removes app-owned acquisitions only, after a fresh client read rather than the progress
 * snapshot. Records bound to a different client endpoint are refused; completed downloads
 * are left for the per-item control surface. Each client removes its jobs together (see
 * `DownloadClientAdapter.removeMany`), the clients at the same time. The removals are written to the
 * ledger together, once; when that write fails, each one is reported as a failure and its record
 * stays active, as does the record of each removal its client did not confirm.
 */
export async function cancelRecords(
  config: Config,
  recordIds: unknown,
  removeFiles: boolean,
  clients: DownloadClients,
): Promise<DownloadCancelResult> {
  if (recordIds !== undefined && !Array.isArray(recordIds)) throw new Error('record_ids must be an array')
  const wanted = recordIds && new Set(recordIds.map(String))
  const { progress, live } = await readDownloadProgress(config, downloadRecords(), clients)
  const cancellations: Cancellation[] = []
  for (const view of Object.values(progress.downloads)) {
    if (wanted && !wanted.has(view.record_id)) continue
    if (view.state === 'unbound') {
      cancellations.push({ view, error: 'This download belongs to a different client URL.' })
      continue
    }
    if (!cancelablePhase(view.phase)) {
      if (wanted) cancellations.push({ view, error: view.error || 'This download already finished.' })
      continue
    }
    const record = findDownloadRecord(view.record_id)
    if (!record) continue
    try {
      assertRemovable(record, view)
      cancellations.push({ view, record })
    } catch (error) {
      cancellations.push({ view, error: errorMessage(error) })
    }
  }

  const removals = cancellations.flatMap(cancellation =>
    cancellation.record ? [{ cancellation, record: cancellation.record }] : [],
  )
  const outcomes = await removeDownloads(
    clients,
    removals.map(({ cancellation, record }) => ({ record, view: cancellation.view, job: live.get(record.id) })),
    removeFiles,
  )
  removals.forEach(({ cancellation }, index) => {
    const outcome = outcomes[index]
    if (outcome.ok) return
    cancellation.record = undefined
    cancellation.error = errorMessage(outcome.error)
  })
  const removed: DownloadCancelResult['removed'] = []
  const failures: DownloadCancelResult['failures'] = []
  for (const { view, record, error } of cancellations) {
    if (record) removed.push({ record_id: record.id, client: record.client })
    else failures.push({ record_id: view.record_id, client: view.client, label: view.title, error: error || '' })
  }
  log(
    'INFO',
    `Cancelled ${removed.length} app-owned download(s)${removeFiles ? ' with files' : ' keeping files'}${failures.length ? `; ${failures.length} failed` : ''} (endpoint ${clients.usenet.endpointId || 'no-sab'})`,
  )
  return { ok: failures.length === 0, removed, failures }
}

/**
 * Single-record controls use the saved ownership and a fresh client read, never the progress snapshot, and answer
 * with the download as it is after the control: as the client confirmed it, read again when the client confirms
 * nothing, or null once removed.
 */
export async function controlRecord(
  config: Config,
  recordId: string,
  action: string,
  deleteFiles: boolean,
  clients: DownloadClients,
): Promise<DownloadControlResult> {
  const record = findDownloadRecord(recordId)
  if (!record || record.removed_at) throw new OwnershipError('Download record not found.', 404)
  if (action !== 'pause' && action !== 'resume' && action !== 'remove')
    throw new OwnershipError('Unknown download action', 400)
  const client = clients[record.protocol]
  // An unconfirmed submission is only forgotten; the client is never touched, so nothing it holds is lost.
  if (record.state === 'acceptance_unknown' && action === 'remove') {
    markDownloadRemoved(record.id)
    invalidateProgressSnapshot()
    client.forgotten?.(record.id)
    log(
      'INFO',
      `Stopped tracking unconfirmed ${record.client} submission for ${record.source_hash.slice(0, 12)}; the client was not changed`,
    )
    return { ok: true, download: null }
  }
  if (!record.endpoint || record.endpoint !== client.endpointId)
    throw new OwnershipError('This download was added through a different client URL; controls are disabled.')
  if (record.state === 'acceptance_unknown')
    throw new OwnershipError('Submission status is unknown; check the download client before controlling this record.')
  // Removal may apply to a finished job, so it reads everything; pause and resume apply only to the working queue.
  const { progress, live } = await readDownloadProgress(config, [record], clients, { queueOnly: action !== 'remove' })
  const view = progress.downloads[record.id]
  if (!view) throw new OwnershipError('Download record not found.', 404)
  const job = live.get(record.id)
  if (action === 'remove') {
    assertRemovable(record, view)
    const [outcome] = await removeDownloads(clients, [{ record, view, job }], deleteFiles)
    if (!outcome.ok) throw outcome.error
    return { ok: true, download: null }
  }
  if (!job?.active) throw new OwnershipError(view.error || client.notControllable)
  let confirmed: LiveJob | void
  try {
    confirmed = await client.control(record.native_id, action)
  } finally {
    invalidateProgressSnapshot()
  }
  if (confirmed) {
    setDownloadPhase(record.id, confirmed.phase)
    return { ok: true, download: withImport(config, liveView(findDownloadRecord(record.id) || record, confirmed)) }
  }
  const after = await readDownloadProgress(config, [record], clients, { queueOnly: true })
  return { ok: true, download: after.progress.downloads[record.id] ?? null }
}

/** How long a finished progress read answers later requests, so several open tabs do not each ask the clients. */
export const PROGRESS_SNAPSHOT_TTL_MS = 1_250

interface ProgressSnapshot {
  /** The settings generation and client endpoints the read was made against. */
  key: string
  read: Promise<AllDownloadProgress>
  /** When the read finished; unset while it runs. */
  settledAt?: number
}

/** The progress read the polling views share, while it runs and for a moment after. */
let sharedProgress: ProgressSnapshot | undefined

function snapshotKey(clients: DownloadClients): string {
  return [currentGeneration(), ...Object.values(clients).map(client => client.endpointId)].join(' ')
}

/**
 * Progress for the polling views. A request that arrives while a read runs shares it, and a read that finished
 * less than `PROGRESS_SNAPSHOT_TTL_MS` ago answers without asking the clients again. Controls, submissions and
 * cancellations drop the snapshot (`invalidateProgressSnapshot`), and anything that acts on the clients reads
 * them afresh instead.
 */
export function progressSnapshot(config: Config, clients: DownloadClients): Promise<AllDownloadProgress> {
  const key = snapshotKey(clients)
  if (
    sharedProgress?.key === key &&
    (sharedProgress.settledAt === undefined || Date.now() - sharedProgress.settledAt < PROGRESS_SNAPSHOT_TTL_MS)
  )
    return sharedProgress.read
  const entry: ProgressSnapshot = { key, read: collectDownloadProgress(config, clients) }
  sharedProgress = entry
  // A read dropped while it ran is never kept, and a failed read is never served again.
  entry.read.then(
    () => {
      if (sharedProgress === entry) entry.settledAt = Date.now()
    },
    () => {
      if (sharedProgress === entry) sharedProgress = undefined
    },
  )
  return entry.read
}

/** Drops the progress snapshot, including a read still running, so the next request asks the clients. */
export function invalidateProgressSnapshot(): void {
  sharedProgress = undefined
}
