import { api } from './http.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import { withArrApi } from './library.js'
import { configuredArrInstances, parseLibraryKey, type ArrInstance } from '../shared/arr-instances.js'
import { readOnlyConfig } from './config.js'
import {
  allDownloadRecords,
  beginLedgerBatch,
  downloadRecords,
  updateDownloadImport,
  type ImportTracking,
  type LibraryTarget,
  type OwnedDownloadRecord,
} from './download-store.js'
import { releaseOwnership, requestedEpisodesOwned } from '../shared/release-ownership.js'
import { sameGroup, samePart, savedPart, seasonParts } from '../shared/season-parts.js'
import { rejectSearchCandidate } from './usenet-search.js'
import type { Config, JsonObject, Release, ResultItem } from './types.js'
import type { AllDownloadProgress, DownloadPhase } from '../shared/download-contracts.js'
import { addToList } from '../shared/maps.js'

const GRACE_MS = 2 * 60_000
const GIVE_UP_MS = 20 * 60_000
const RESCAN_SETTLE_MS = 3 * 60_000
const QUEUE_WINDOW_MS = 24 * 60 * 60_000
const RECHECK_WINDOW_MS = 14 * 24 * 60 * 60_000
const WAITING_WINDOW_MS = 30 * 24 * 60 * 60_000
const BLOCKED_NOTIFY_MS = 5 * 60_000
const QUEUE_RETRY_MS = 5 * 60_000
const NOTIFY_RETRY_MS = 5 * 60_000

const elapsed = (now: number, since: string | undefined) => {
  const at = Date.parse(since || '')
  return Number.isFinite(at) ? now - at : Infinity
}
/** Only a system clock set back since leaves a longer wait than was set, and it holds nothing. */
const waitOver = (now: number, until: number, wait: number) => until <= now || until - now > wait

type SeasonResults = Map<string, ResultItem>
const seasonKey = (libraryKey: string, season: number | null | undefined) => `${libraryKey}|${Number(season || 0)}`
function seasonResults(results: ResultItem[]): SeasonResults {
  const bySeason: SeasonResults = new Map()
  for (const item of results) {
    if (item.library_key === undefined) continue
    const key = seasonKey(item.library_key, item.season)
    if (!bySeason.has(key)) bySeason.set(key, item)
  }
  return bySeason
}
const resultOf = (results: SeasonResults, target: LibraryTarget) => results.get(seasonKey(target.key, target.season))

export const MISMATCH_MESSAGE = 'The downloaded files are not the release SeaDex lists; their sizes differ.'

/** A download sent for a season while it was one part without a label can hold the parts it has been split into since. */
const partsOf = (result: ResultItem, target: LibraryTarget) => {
  if (!target.part) return seasonParts(result)
  const part = savedPart(result, target.part)
  return part ? [part] : []
}

function localSizeOf(result: ResultItem | undefined, target: LibraryTarget): number | undefined {
  const sizes = result ? partsOf(result, target).map(part => part.localSize) : []
  return sizes.length && sizes.every(size => size !== undefined)
    ? sizes.reduce((sum, size) => sum + size, 0)
    : undefined
}

function targetOwned(results: SeasonResults, target: LibraryTarget): boolean | null {
  const result = resultOf(results, target)
  if (!result) return null
  const releases = groupReleases(result, target)
  if (releases.length) return requestedEpisodesOwned(releases, target.episodes)
  if (target.episodes?.length && result.precise_part_ownership) return false
  const part = savedPart(result, target.part)
  if (part) return part.holds(target.group)
  if (target.part && result.precise_part_ownership) return false
  return result.have.some(group => sameGroup(group, target.group))
}

const groupReleases = (result: ResultItem, target: LibraryTarget) =>
  partsOf(result, target)
    .flatMap(part => part.releases)
    .map(({ release }) => release)
    .filter(release => sameGroup(release.releaseGroup, target.group))

/** An old file of the group can stay for a requested episode while the others are imported, or for good. */
function newFilesDiffer(release: Release, target: LibraryTarget): boolean {
  if (!release.mismatched_sizes) return true
  return Object.entries(release.mismatched_sizes).some(
    ([episode, size]) =>
      (!target.episodes || target.episodes.includes(Number(episode))) && size !== target.mismatched_sizes?.[episode],
  )
}

function targetMismatched(results: SeasonResults, target: LibraryTarget): boolean {
  const result = resultOf(results, target)
  const size = localSizeOf(result, target)
  if (!result || target.local_size === undefined || size === undefined || size === target.local_size) return false
  const mismatched = groupReleases(result, target).some(
    release => releaseOwnership(release) === 'mismatched' && newFilesDiffer(release, target),
  )
  return mismatched && targetOwned(results, target) !== true
}

const sharesTarget = (left: LibraryTarget, right: LibraryTarget): boolean =>
  left.key === right.key &&
  left.season === right.season &&
  samePart(left.part, right.part) &&
  sameGroup(left.group, right.group) &&
  (!left.episodes || !right.episodes || left.episodes.some(episode => right.episodes!.includes(episode)))

const STOPPED_PHASES: Partial<Record<DownloadPhase, true>> = { missing: true, error: true, unavailable: true }

/** When each download was first read as failed, gone from its client or saved under another address, by record ID. */
let stoppedSince: ReadonlyMap<string, number> = new Map()

function noteStopped({ downloads }: ProgressViews, now: number): void {
  stoppedSince = new Map(
    Object.values(downloads)
      .filter(view => STOPPED_PHASES[view.phase])
      .map(({ record_id }) => [record_id, Math.min(stoppedSince.get(record_id) ?? now, now)]),
  )
}

/**
 * How long ago the last download of the same release finished or was given up, and 0 while one is unfinished or stuck.
 * Each waits for every episode the release was sent for, so none can be judged before that one had its time.
 */
export function releaseAges(now: number): (record: OwnedDownloadRecord) => number {
  const bySeason = new Map<string, OwnedDownloadRecord[]>()
  // A removed download still tells when it stopped holding back the others.
  for (const record of allDownloadRecords())
    if (record.import && record.state === 'accepted')
      for (const key of new Set(record.library?.map(target => seasonKey(target.key, target.season))))
        addToList(bySeason, key, record)
  const finished = ({ since, completed_at }: ImportTracking) => elapsed(now, completed_at || since)
  return record => {
    const own = record.import!
    // Two stuck ones do not hold each other back, or neither would ever be judged once its queue entry is gone.
    const heldFor = ({ state }: ImportTracking) =>
      state === 'waiting' ? WAITING_WINDOW_MS : state === 'blocked' && own.state !== state ? QUEUE_WINDOW_MS : 0
    const age = (other: OwnedDownloadRecord) =>
      Math.max(
        0,
        finished(other.import!) - heldFor(other.import!),
        other.removed_at ? elapsed(now, other.removed_at) : 0,
        now - (stoppedSince.get(other.id) ?? now),
      )
    const others = record.library!.flatMap(target =>
      (bySeason.get(seasonKey(target.key, target.season)) || []).filter(
        other => other.id !== record.id && other.library!.some(each => sharesTarget(target, each)),
      ),
    )
    return Math.min(finished(own), ...others.map(age))
  }
}

/** False where the library holds what it held at the send, so a release already owned then proves nothing. */
const filesChanged = (results: SeasonResults, target: LibraryTarget): boolean => {
  const result = resultOf(results, target)
  const size = localSizeOf(result, target)
  return target.local_size === undefined || size === undefined || size !== target.local_size
}

const unprovenNzb = (record: OwnedDownloadRecord) =>
  record.provider === 'prowlarr' && record.proof !== undefined && record.proof !== 'exact'

export interface SettleDependencies {
  rejectCandidate: (sourceId: string, entryId: string) => boolean
}

const settleDefaults: SettleDependencies = {
  rejectCandidate: (sourceId, entryId) => rejectSearchCandidate(readOnlyConfig(), sourceId, entryId),
}

/**
 * Counts as imported only once the library holds the release for every season it was sent for: the queue of Sonarr or
 * Radarr explains delays, but only the files prove the outcome. A mismatch is final.
 */
export function settleImports(
  results: ResultItem[],
  now = Date.now(),
  dependencies: SettleDependencies = settleDefaults,
): number {
  let settled = 0
  const bySeason = seasonResults(results)
  const batch = beginLedgerBatch()
  const ageOf = releaseAges(now)
  for (const record of downloadRecords()) {
    const tracking = record.import
    if (!tracking || !record.library?.length) continue
    if (tracking.state === 'imported' || tracking.state === 'mismatch') continue
    // A download can finish, be imported and leave its client between two reads.
    const leftUnseen = tracking.state === 'waiting' && record.last_phase === 'missing'
    if (tracking.state === 'waiting' && !leftUnseen) continue
    if (leftUnseen && !record.library.some(target => filesChanged(bySeason, target))) continue
    if (ageOf(record) > RECHECK_WINDOW_MS) continue
    if (!leftUnseen && unprovenNzb(record) && record.library.some(target => targetMismatched(bySeason, target))) {
      try {
        if (record.entry_id && !dependencies.rejectCandidate(record.source_hash, record.entry_id))
          log('INFO', 'The search result of a mismatched download is no longer known; nothing to reject')
      } catch (error) {
        log('WARNING', `Could not reject the search result of a mismatched download: ${errorMessage(error)}`)
        continue
      }
      batch.updateImport(record, {
        state: 'mismatch',
        message: MISMATCH_MESSAGE,
        notified: undefined,
        rescans: undefined,
        rescan_at: undefined,
      })
      log(
        'WARNING',
        `Downloaded files are not the listed release: ${record.card?.title || record.labels[0] || record.source_hash.slice(0, 12)}${record.card?.release_group ? ` [${record.card.release_group}]` : ''}`,
      )
      continue
    }
    const known = record.library
      .map(target => targetOwned(bySeason, target))
      .filter((owned): owned is boolean => owned !== null)
    if (!known.length || !known.every(Boolean)) continue
    batch.updateImport(record, { state: 'imported', message: undefined })
    settled += 1
    log(
      'INFO',
      `Import confirmed for ${record.card?.title || record.labels[0] || record.source_hash.slice(0, 12)}${record.card?.release_group ? ` [${record.card.release_group}]` : ''}`,
    )
  }
  batch.commit()
  return settled
}

export interface ArrQueueItem {
  downloadId: string
  state: string
  status: string
  messages: string[]
  completed?: boolean
}

const QUEUE_PAGE = 1000

export async function readArrQueue(instance: ArrInstance): Promise<ArrQueueItem[]> {
  const unknown = instance.kind === 'sonarr' ? 'includeUnknownSeriesItems' : 'includeUnknownMovieItems'
  const read = async (pageSize: number) => {
    const data = (await withArrApi(instance, base =>
      api(`${base}/queue?page=1&pageSize=${pageSize}&${unknown}=true`, instance.key, {}, instance.kind === 'sonarr'),
    )) as JsonObject
    const records: JsonObject[] = Array.isArray(data) ? data : Array.isArray(data?.records) ? data.records : []
    return { records, total: Number(data?.totalRecords) || 0 }
  }
  let { records, total } = await read(QUEUE_PAGE)
  // One larger page, not a second one: rows move between pages while the queue changes, and one missed reads as gone.
  if (total > records.length) ({ records, total } = await read(total + QUEUE_PAGE))
  if (total > records.length)
    throw new Error(`the queue has ${total} entries, but only ${records.length} were returned`)
  return records.map(record => {
    const messages = [
      ...(Array.isArray(record.statusMessages)
        ? record.statusMessages.flatMap((entry: JsonObject) =>
            Array.isArray(entry?.messages) && entry.messages.length ? entry.messages : [entry?.title],
          )
        : []),
      record.errorMessage,
    ]
      .filter((message): message is string => typeof message === 'string' && Boolean(message.trim()))
      .map(message => message.trim())
    return {
      downloadId: String(record.downloadId || ''),
      state: String(record.trackedDownloadState || ''),
      status: String(record.trackedDownloadStatus || ''),
      messages: [...new Set(messages)],
      completed: String(record.status || '').toLowerCase() === 'completed',
    }
  })
}

export function queueProblem(item: ArrQueueItem, appName: string): string | null {
  const state = item.state.toLowerCase()
  // A finished download whose folder Sonarr or Radarr cannot reach keeps the state `downloading`, with a warning.
  const awaitsImport = state === 'importpending' || (state === 'downloading' && item.completed)
  const stuck =
    state === 'importblocked' ||
    state === 'failedpending' ||
    state === 'failed' ||
    state === 'ignored' ||
    (awaitsImport && item.status.toLowerCase() !== 'ok' && item.messages.length > 0)
  if (!stuck) return null
  const detail = item.messages.slice(0, 3).join(' ').slice(0, 400)
  return detail || `${appName} reports a problem importing this download.`
}

export interface ImportProblem {
  title: string
  season: number | null
  releaseGroup: string
  app: string
  state: 'blocked' | 'not_imported' | 'mismatch'
  message: string
}

type ProgressViews = Pick<AllDownloadProgress, 'downloads'>

export interface FollowDependencies {
  readProgress: (config: Config) => Promise<ProgressViews>
  readQueue: (instance: ArrInstance) => Promise<ArrQueueItem[]>
  requestScan: (instance: ArrInstance, itemId: number) => void
  notify: (config: Config, problem: ImportProblem) => Promise<boolean>
  scanRunning: () => boolean
  now?: () => number
}

const queueRetryAt = new Map<string, number>()
let notifyRetryAt = 0
export function resetImportFollowRuntime(): void {
  queueRetryAt.clear()
  stoppedSince = new Map()
  notifyRetryAt = 0
}

function queueByDownload(queue: ArrQueueItem[]): Map<string, ArrQueueItem> {
  const byDownload = new Map<string, ArrQueueItem>()
  for (const item of queue) {
    const id = item.downloadId.toLowerCase()
    if (!byDownload.has(id)) byDownload.set(id, item)
  }
  return byDownload
}

function instanceOfRecord(instances: ArrInstance[], record: OwnedDownloadRecord): ArrInstance | undefined {
  const target = parseLibraryKey(record.library?.[0]?.key || '')
  return target ? instances.find(instance => instance.id === target.instanceId) : undefined
}

type ProblemTracking = ImportTracking & { state: ImportProblem['state'] }

const problemToReport = (tracking: ImportTracking | undefined, now: number): tracking is ProblemTracking =>
  (tracking?.state === 'blocked' || tracking?.state === 'not_imported' || tracking?.state === 'mismatch') &&
  !tracking.notified &&
  elapsed(now, tracking.since) < QUEUE_WINDOW_MS

const reportsProblems = (config: Config, now: number): boolean =>
  Boolean(config.notify_enabled && config.notify_import_problems && config.webhook) &&
  waitOver(now, notifyRetryAt, NOTIFY_RETRY_MS)

export function importsToFollow(config: Config, now = Date.now()): boolean {
  const instances = configuredArrInstances(config)
  const reporting = reportsProblems(config, now)
  const ageOf = releaseAges(now)
  return downloadRecords().some(record => {
    const tracking = record.import
    if (!tracking || record.state !== 'accepted') return false
    if (tracking.state === 'waiting') return elapsed(now, tracking.since) < WAITING_WINDOW_MS
    if (tracking.state === 'pending')
      return Boolean(instanceOfRecord(instances, record)) && ageOf(record) < RECHECK_WINDOW_MS
    if (tracking.state === 'blocked' && record.library?.length && ageOf(record) < QUEUE_WINDOW_MS) return true
    return reporting && problemToReport(tracking, now)
  })
}

/**
 * Rescans are requested only after the ledger write, so a failed write never repeats them, and only for the downloads
 * whose change it applied: a scan can settle an import while the queues are read.
 */
export async function followImports(config: Config, dependencies: FollowDependencies): Promise<void> {
  const now = (dependencies.now || Date.now)()
  if (!importsToFollow(config, now)) return
  try {
    noteStopped(await dependencies.readProgress(config), now)
  } catch (error) {
    log('WARNING', `Import follow-up could not read the download clients: ${errorMessage(error)}`)
  }

  const instances = configuredArrInstances(config)
  const open = downloadRecords().filter(
    record =>
      record.import &&
      record.library?.length &&
      (record.import.state === 'pending' || record.import.state === 'blocked'),
  )
  const batch = beginLedgerBatch()
  const ageOf = releaseAges(now)
  const afterWrite: [string, () => void][] = []
  const decide = (record: OwnedDownloadRecord, change: Partial<ImportTracking>, then: () => void = () => {}) => {
    batch.updateImport(record, change)
    afterWrite.push([record.id, then])
  }
  const requestRescan = (instance: ArrInstance, record: OwnedDownloadRecord) => {
    const itemIds = record.library!.flatMap(target => parseLibraryKey(target.key)?.itemId ?? [])
    for (const itemId of new Set(itemIds)) dependencies.requestScan(instance, itemId)
  }
  const rescanned = { rescan_at: new Date(now).toISOString() }
  const rescan = (instance: ArrInstance, record: OwnedDownloadRecord) =>
    decide(record, { ...rescanned, rescans: (record.import!.rescans || 0) + 1 }, () => requestRescan(instance, record))
  const rescanDone = (tracking: ImportTracking) =>
    elapsed(now, tracking.rescan_at) > RESCAN_SETTLE_MS && !dependencies.scanRunning()
  const byInstance = new Map<ArrInstance, OwnedDownloadRecord[]>()
  for (const record of open) {
    const instance = instanceOfRecord(instances, record)
    if (!instance) continue
    addToList(byInstance, instance, record)
  }
  const watchedBy = new Map<ArrInstance, OwnedDownloadRecord[]>()
  for (const [instance, records] of byInstance) {
    const watched: OwnedDownloadRecord[] = []
    for (const record of records) {
      const tracking = record.import!
      const age = ageOf(record)
      if (age < QUEUE_WINDOW_MS) watched.push(record)
      else if (tracking.state === 'pending' && age < RECHECK_WINDOW_MS) {
        if (age - elapsed(now, tracking.rescan_at) < QUEUE_WINDOW_MS) rescan(instance, record)
        else if (rescanDone(tracking))
          decide(record, {
            state: 'not_imported',
            message: `${instance.name} did not import this download within a day.`,
          })
      }
    }
    if (watched.length && waitOver(now, queueRetryAt.get(instance.id) || 0, QUEUE_RETRY_MS))
      watchedBy.set(instance, watched)
  }
  const queues = await Promise.all(
    [...watchedBy.keys()].map(instance =>
      dependencies.readQueue(instance).then(
        queue => ({ queue }),
        (error: unknown) => ({ error }),
      ),
    ),
  )
  for (const [index, [instance, watched]] of [...watchedBy].entries()) {
    const read = queues[index]
    if ('error' in read) {
      queueRetryAt.set(instance.id, now + QUEUE_RETRY_MS)
      log('WARNING', `Import follow-up could not read the ${instance.name} queue: ${errorMessage(read.error)}`)
      continue
    }
    queueRetryAt.delete(instance.id)
    const queued = queueByDownload(read.queue)
    for (const record of watched) {
      const tracking = record.import!
      const item = record.native_id ? queued.get(record.native_id.toLowerCase()) : undefined
      if (item) {
        const problem = queueProblem(item, instance.name)
        const newlyBlocked = tracking.state !== 'blocked'
        if (problem && (newlyBlocked || !tracking.rescan_at || tracking.message !== problem)) {
          // Sonarr also blocks a season pack for the episodes that were not requested, once it has imported the others,
          // and the pack can have been blocked for another reason until then.
          decide(record, { state: 'blocked', message: problem, rescans: undefined, ...rescanned }, () => {
            requestRescan(instance, record)
            if (newlyBlocked)
              log(
                'WARNING',
                `${instance.name} is not importing ${record.card?.title || record.source_hash.slice(0, 12)}: ${problem}`,
              )
          })
        } else if (!problem && !newlyBlocked) {
          decide(record, { state: 'pending', message: undefined })
        }
        continue
      }
      if (elapsed(now, tracking.completed_at || tracking.since) < GRACE_MS) continue
      const age = ageOf(record)
      if (!tracking.rescans || (age > GIVE_UP_MS && tracking.rescans < 2)) rescan(instance, record)
      else if (age > GIVE_UP_MS && rescanDone(tracking)) {
        const message = `${instance.name} is not handling this download and the library files did not change. Check that ${instance.name} watches the "${record.category}" category and can reach the download folder.`
        decide(record, { state: 'not_imported', message }, () =>
          log(
            'WARNING',
            `Download finished but was not imported: ${record.card?.title || record.source_hash.slice(0, 12)} (${instance.name})`,
          ),
        )
      }
    }
  }

  const written = new Set(batch.commit().map(record => record.id))
  for (const [id, then] of afterWrite) if (written.has(id)) then()

  if (!reportsProblems(config, now)) return
  for (const record of downloadRecords()) {
    const tracking = record.import
    if (!problemToReport(tracking, now)) continue
    if (tracking.state === 'blocked' && (elapsed(now, tracking.since) < BLOCKED_NOTIFY_MS || !rescanDone(tracking)))
      continue
    const instance = instanceOfRecord(instances, record)
    const sent = await dependencies.notify(config, {
      title: record.card?.title || record.labels[0] || record.source_hash,
      season: record.card?.season ?? null,
      releaseGroup: record.card?.release_group || '',
      app: instance?.name || 'Sonarr or Radarr',
      state: tracking.state,
      message: tracking.message || '',
    })
    if (sent) updateDownloadImport(record.id, { notified: true }, record)
    else notifyRetryAt = now + NOTIFY_RETRY_MS
  }
}
