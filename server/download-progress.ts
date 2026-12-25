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
  ImportState,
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
  importTracks,
  ledgerRevision,
  markDownloadRemoved,
  setDownloadNative,
  setDownloadPhase,
  type ImportTrack,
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
import { releaseAges } from './import-follow.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'

export { OwnershipError }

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

function importExpired(track: ImportTrack): boolean {
  const { state, since } = track.tracking
  if (state === 'waiting' || state === 'imported') return false
  const now = Date.now()
  if (!(now - Date.parse(since) > IMPORT_ATTENTION_MS)) return false
  // A pending one may still be held back by another download of its release, and is reported after that.
  return state !== 'pending' || !track.library.length || releaseAges(now)(track) > IMPORT_ATTENTION_MS
}

/** Where several instances import a download, the first of these states that one of them is in is shown. */
const SHOWN_FIRST: readonly ImportState[] = ['mismatch', 'blocked', 'not_imported', 'pending', 'waiting', 'imported']

function importView(config: Config, record: OwnedDownloadRecord): DownloadImport | undefined {
  const instances = arrInstances(config).filter(({ url }) => url)
  const tracks = importTracks(record).map(track => {
    const home = parseLibraryKey(track.library[0]?.key || '')
    const instance = instances.find(each => each.id === home?.instanceId)
    return { ...track, instance, app: instance?.name ?? home?.arr ?? 'Sonarr or Radarr' }
  })
  const known = tracks.filter(({ instance }) => instance)
  const shown = (known.length ? known : tracks).filter(track => !importExpired(track))
  const state = SHOWN_FIRST.find(each => shown.some(({ tracking }) => tracking.state === each))
  if (!state) return undefined
  const alike = shown.filter(({ tracking }) => tracking.state === state)
  const [{ app, tracking }] = alike
  return {
    state,
    app: tracking.message ? app : alike.map(each => each.app).join(' and '),
    ...(tracking.message ? { message: tracking.message } : {}),
    ...(tracking.completed_at ? { completed_at: tracking.completed_at } : {}),
  }
}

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
    phase: record.last_phase === 'error' ? 'error' : 'unavailable',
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

function hasFinished(record: OwnedDownloadRecord): boolean {
  return (
    record.last_phase === 'complete' ||
    record.last_phase === 'seeding' ||
    importTracks(record).some(({ tracking }) => tracking.state !== 'waiting')
  )
}

function nothingLeftToFollow(config: Config, record: OwnedDownloadRecord): boolean {
  return (importView(config, record)?.state ?? 'imported') === 'imported'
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

function withImport(config: Config, view: DownloadProgress): DownloadProgress {
  const tracked = findDownloadRecord(view.record_id)
  const state = tracked && importView(config, tracked)
  if (state) view.import = state
  return view
}

const UNOBSERVED_GRACE_MS = 10 * 60_000

function isStaleUnobserved(record: OwnedDownloadRecord): boolean {
  if (record.last_phase || record.state !== 'accepted') return false
  const added = Date.parse(record.added_at)
  return Number.isFinite(added) && Date.now() - added > UNOBSERVED_GRACE_MS
}

function onItsWay(record: OwnedDownloadRecord): boolean {
  if (!record.last_phase) return record.state === 'accepted' && !isStaleUnobserved(record)
  // Only a later read tells whether the download came back, and no read happens without one on its way.
  if (record.last_phase === 'missing') return Date.now() - Date.parse(record.updated_at) < UNOBSERVED_GRACE_MS
  return movingPhase(record.last_phase)
}

export function activeDownloads(): ActiveDownloads {
  const count = downloadRecords().filter(onItsWay).length
  return { count, revision: ledgerRevision(), finished: finishedRevision() }
}

interface ProgressRead {
  progress: AllDownloadProgress
  live: Map<string, LiveJob>
}

interface ClientRead {
  downloads: Record<string, DownloadProgress>
  live: Map<string, LiveJob>
  complete: boolean
}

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
      batch.setPhase(record, job.phase)
    } else if (queueOnly) {
      // Only the working queue was read: the job may have moved on, so nothing is concluded from its absence.
      downloads[record.id] = clientState.complete
        ? { ...baseProgress(record), error: client.notControllable }
        : absentView(record, client, false)
    } else if (clientState.complete && hasFinished(record)) {
      if (nothingLeftToFollow(config, record)) {
        batch.markRemoved(record)
        handedOff++
      } else downloads[record.id] = handedOffView(record)
    } else if (clientState.complete && client.nativeIdIsSourceHash && isStaleUnobserved(record)) {
      batch.markRemoved(record)
      retired++
    } else {
      downloads[record.id] = absentView(record, client, clientState.complete)
      if (clientState.complete && record.last_phase) batch.setPhase(record, 'missing')
    }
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
  for (const view of Object.values(downloads)) withImport(config, view)
  return {
    progress: { ok: true, downloads, ...(unavailable.length ? { unavailable_clients: unavailable } : {}) },
    live,
  }
}

export async function collectDownloadProgress(config: Config, clients: DownloadClients): Promise<AllDownloadProgress> {
  const { progress } = await readDownloadProgress(config, downloadRecords(), clients)
  // The revision below says a removal made while the clients answered is known, so its download must not be listed.
  const tracked = new Set(downloadRecords().map(record => record.id))
  const downloads = Object.fromEntries(Object.entries(progress.downloads).filter(([id]) => tracked.has(id)))
  return { ...progress, downloads, revision: ledgerRevision() }
}

export async function listCancelable(config: Config, clients: DownloadClients): Promise<CancelableDownloads> {
  const progress = await collectDownloadProgress(config, clients)
  return { ok: true, items: cancelableDownloads(Object.values(progress.downloads), currentResults().results) }
}

function assertRemovable(record: OwnedDownloadRecord, view: DownloadProgress): void {
  if (record.state === 'acceptance_unknown')
    throw new OwnershipError('Submission status is unknown; check the download client before removing this record.')
  if (!view.capabilities.remove)
    throw new OwnershipError(view.error || 'This download cannot be removed in its current state.')
}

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

interface Removal {
  record: OwnedDownloadRecord
  view: DownloadProgress
  job: LiveJob | undefined
}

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
      if (outcomes[index].ok) batch.markRemoved(record)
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

interface Cancellation {
  view: DownloadProgress
  record?: OwnedDownloadRecord
  error?: string
}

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

export const PROGRESS_SNAPSHOT_TTL_MS = 1_250

interface ProgressSnapshot {
  key: string
  read: Promise<AllDownloadProgress>
  settledAt?: number
}

let sharedProgress: ProgressSnapshot | undefined

function snapshotKey(clients: DownloadClients): string {
  return [currentGeneration(), ...Object.values(clients).map(client => client.endpointId)].join(' ')
}

export function progressSnapshot(config: Config, clients: DownloadClients): Promise<AllDownloadProgress> {
  const key = snapshotKey(clients)
  if (
    sharedProgress?.key === key &&
    (sharedProgress.settledAt === undefined || performance.now() - sharedProgress.settledAt < PROGRESS_SNAPSHOT_TTL_MS)
  )
    return sharedProgress.read
  const entry: ProgressSnapshot = { key, read: collectDownloadProgress(config, clients) }
  sharedProgress = entry
  entry.read.then(
    () => {
      if (sharedProgress === entry) entry.settledAt = performance.now()
    },
    () => {
      if (sharedProgress === entry) sharedProgress = undefined
    },
  )
  return entry.read
}

export function invalidateProgressSnapshot(): void {
  sharedProgress = undefined
}
