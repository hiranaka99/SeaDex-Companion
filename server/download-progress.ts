import type { Config } from './types.js'
import type {
  AllDownloadProgress,
  CancelableDownloads,
  DownloadCancelResult,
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
  donePhase,
  downloadRecords,
  downloadRows,
  downloadSelected,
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
    size: record.card?.size || 0,
    associations: [...downloadRows(record.id)],
    ...(record.scope ? { scope: [...record.scope] } : {}),
    progress: 0,
    downloaded: 0,
    total_size: 0,
    speed: 0,
    capabilities: { pause: false, resume: false, remove: false, remove_files: false },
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
  }
}

const sending = new Set<string>()

/** Forgotten before its send ends, a download the client then accepts would be followed nowhere. */
export async function whileSending(recordId: string, send: () => Promise<unknown>): Promise<void> {
  sending.add(recordId)
  try {
    await send()
  } finally {
    sending.delete(recordId)
  }
}

const sendingText = (record: OwnedDownloadRecord, client: DownloadClientAdapter): string =>
  `The ${record.protocol === 'usenet' ? 'NZB' : 'torrent'} is being sent to ${client.label}.`

function unconfirmedView(record: OwnedDownloadRecord, client: DownloadClientAdapter): DownloadProgress {
  const view = baseProgress(record)
  if (sending.has(record.id)) return { ...view, phase: 'queued', state: 'sending', error: sendingText(record, client) }
  return {
    ...view,
    phase: 'acceptance_unknown',
    error: `Submission status unknown. Check ${client.label} before retrying.`,
    capabilities: { ...view.capabilities, stop_tracking: true },
  }
}

function unboundView(record: OwnedDownloadRecord, client: DownloadClientAdapter): DownloadProgress {
  const view = baseProgress(record)
  return {
    ...view,
    phase: record.last_phase === 'error' ? 'error' : 'unavailable',
    state: 'unbound',
    error: `Sent to another ${client.label} address. Set that address again to control this download, or stop tracking it if the address is gone.`,
    capabilities: { ...view.capabilities, stop_tracking: true },
  }
}

function absentView(
  record: OwnedDownloadRecord,
  client: DownloadClientAdapter,
  readComplete: boolean,
): DownloadProgress {
  const view = baseProgress(record)
  if (!readComplete) return { ...view, error: `${client.label} could not be reached; showing the last known state.` }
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
  return donePhase(record.last_phase) || importTracks(record).some(({ tracking }) => tracking.state !== 'waiting')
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
  return Date.now() - Date.parse(record.added_at) > UNOBSERVED_GRACE_MS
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

const SELECTION_RETRY_MS = 60_000
const selectionRetries = new Map<string, number>()

/** A send cut short by a restart or a lost answer leaves a torrent with every file on. */
function finishSelection(client: DownloadClientAdapter, { id, native_id }: OwnedDownloadRecord): void {
  if (!client.finishSelection || performance.now() < (selectionRetries.get(id) ?? 0)) return
  selectionRetries.set(id, Infinity)
  const pending = () => {
    const record = findDownloadRecord(id)
    return record?.selecting && !record.removed_at ? (record.scope ?? []) : null
  }
  void client
    .finishSelection(native_id, pending, () => downloadSelected(id))
    .then(
      () => void selectionRetries.delete(id),
      (error: unknown) => {
        selectionRetries.set(id, performance.now() + SELECTION_RETRY_MS)
        log('WARNING', `Could not finish choosing the files of a torrent, trying again later: ${errorMessage(error)}`)
      },
    )
    .finally(invalidateProgressSnapshot)
}

/** Resumed before its files are chosen, the torrent would download all of them. */
const whileSelecting = (job: LiveJob): LiveJob => ({
  ...job,
  phase: job.phase === 'paused' ? 'queued' : job.phase,
  capabilities: { ...job.capabilities, pause: false, resume: false },
})

let saveFailed = false

/** A full disk must not stop a read: removing downloads is what frees it. The next read finds the same changes again. */
function saveRead(save: () => unknown): boolean {
  try {
    save()
    saveFailed = false
  } catch (error) {
    if (!saveFailed)
      log('WARNING', `Could not save the state of the downloads, trying again at the next read: ${errorMessage(error)}`)
    saveFailed = true
  }
  return !saveFailed
}

interface ProgressRead {
  progress: AllDownloadProgress
  live: Map<string, LiveJob>
}

interface ClientRead {
  downloads: Record<string, DownloadProgress>
  live: Map<string, LiveJob>
  /** What to log once the read is saved. */
  untracked: string[]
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
    if (unconfirmed && client.nativeIdIsSourceHash && clientState.jobs.has(record.source_hash)) {
      const { id, source_hash } = record
      saveRead(() => setDownloadNative(id, source_hash))
      record = findDownloadRecord(id) || record
    }
    if (record.state === 'acceptance_unknown') {
      downloads[record.id] = unconfirmedView(record, client)
      continue
    }
    const listed = clientState.jobs.get(record.native_id)
    if (listed && record.selecting) finishSelection(client, record)
    const job = listed && record.selecting ? whileSelecting(listed) : listed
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
      } else {
        downloads[record.id] = handedOffView(record)
        // A part linked since the last read waits for a finish that no later read can see.
        if (record.last_phase && donePhase(record.last_phase)) batch.setPhase(record, record.last_phase)
      }
    } else if (clientState.complete && client.nativeIdIsSourceHash && isStaleUnobserved(record)) {
      batch.markRemoved(record)
      retired++
    } else {
      downloads[record.id] = absentView(record, client, clientState.complete)
      if (clientState.complete && record.last_phase) batch.setPhase(record, 'missing')
    }
  }
  const untracked: string[] = []
  if (handedOff)
    untracked.push(
      `Stopped tracking ${handedOff} finished ${client.jobNoun}(s) that left ${client.label}; the client was not changed`,
    )
  if (retired)
    untracked.push(
      `Stopped tracking ${retired} ${client.jobNoun}(s) that were never seen in ${client.label}; the client was not changed`,
    )
  return { downloads, live, untracked }
}

async function readDownloadProgress(
  config: Config,
  records: readonly OwnedDownloadRecord[],
  clients: DownloadClients,
  { queueOnly = false }: { queueOnly?: boolean } = {},
): Promise<ProgressRead> {
  const downloads: Record<string, DownloadProgress> = {}
  const live = new Map<string, LiveJob>()
  const batch = beginLedgerBatch()
  const reads = await Promise.all(
    Object.values(clients)
      .map(client => ({ client, own: records.filter(record => record.protocol === client.protocol) }))
      .filter(({ own }) => !queueOnly || own.length)
      .map(({ client, own }) => readClient(config, client, own, batch, queueOnly)),
  )
  for (const read of reads) {
    Object.assign(downloads, read.downloads)
    for (const [recordId, job] of read.live) live.set(recordId, job)
  }
  if (saveRead(() => batch.commit())) for (const message of reads.flatMap(read => read.untracked)) log('INFO', message)
  for (const view of Object.values(downloads)) withImport(config, view)
  return { progress: { ok: true, downloads }, live }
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

function assertRemovable(view: DownloadProgress): void {
  if (!view.capabilities.remove)
    throw new OwnershipError(view.error || 'This download cannot be removed in its current state.')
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
        const answered = await client
          .removeMany(jobs)
          .catch((error: unknown) => jobs.map((): RemovalOutcome => ({ ok: false, error })))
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
  recordIds: readonly string[],
  removeFiles: boolean,
  clients: DownloadClients,
): Promise<DownloadCancelResult> {
  const wanted = new Set(recordIds)
  const { progress, live } = await readDownloadProgress(config, downloadRecords(), clients)
  const cancellations: Cancellation[] = []
  for (const view of Object.values(progress.downloads)) {
    if (!wanted.has(view.record_id)) continue
    if (view.state === 'unbound') {
      cancellations.push({ view, error: 'This download belongs to a different client URL.' })
      continue
    }
    if (!cancelablePhase(view.phase)) {
      cancellations.push({ view, error: view.error || 'This download already finished.' })
      continue
    }
    const record = findDownloadRecord(view.record_id)
    if (!record) continue
    try {
      assertRemovable(view)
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
  if (action !== 'pause' && action !== 'resume' && action !== 'remove' && action !== 'stop_tracking')
    throw new OwnershipError('Unknown download action', 400)
  const client = clients[record.protocol]
  const bound = Boolean(record.endpoint) && record.endpoint === client.endpointId
  if (record.state === 'acceptance_unknown' && sending.has(record.id))
    throw new OwnershipError(`${sendingText(record, client)} Try again in a moment.`)
  if (action === 'stop_tracking') {
    if (bound && record.state !== 'acceptance_unknown')
      throw new OwnershipError(`This download can be controlled in ${client.label} again, so it is still tracked.`)
    markDownloadRemoved(record.id)
    invalidateProgressSnapshot()
    client.forgotten?.(record.id)
    log(
      'INFO',
      `Stopped tracking ${bound ? 'an unconfirmed send' : 'a download sent to another address'} (${client.label}, ${record.source_hash.slice(0, 12)}); the client was not changed`,
    )
    return { ok: true, download: null }
  }
  if (!bound) throw new OwnershipError('This download was added through a different client URL; controls are disabled.')
  if (record.state === 'acceptance_unknown')
    throw new OwnershipError('Submission status is unknown; check the download client before controlling this record.')
  const { progress, live } = await readDownloadProgress(config, [record], clients, { queueOnly: action !== 'remove' })
  const view = progress.downloads[record.id]
  if (!view) throw new OwnershipError('Download record not found.', 404)
  const job = live.get(record.id)
  if (action === 'remove') {
    assertRemovable(view)
    const [outcome] = await removeDownloads(clients, [{ record, view, job }], deleteFiles)
    if (!outcome.ok) throw outcome.error
    return { ok: true, download: null }
  }
  if (!job?.active) throw new OwnershipError(view.error || client.notControllable)
  if (record.selecting)
    throw new OwnershipError('The files of this torrent are still being chosen; try again in a moment.')
  let confirmed: LiveJob | void
  try {
    confirmed = await client.control(record.native_id, action)
  } finally {
    invalidateProgressSnapshot()
  }
  if (confirmed) {
    const { phase } = confirmed
    saveRead(() => setDownloadPhase(record.id, phase))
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
