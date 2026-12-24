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
import { sameGroup, seasonPart } from '../shared/season-parts.js'
import { rejectSearchCandidate } from './usenet-search.js'
import type { Config, JsonObject, ResultItem } from './types.js'
import type { AllDownloadProgress, DownloadPhase, DownloadProgress } from '../shared/download-contracts.js'
import { addToList } from '../shared/maps.js'

const GRACE_MS = 2 * 60_000
const GIVE_UP_MS = 20 * 60_000
const RESCAN_SETTLE_MS = 3 * 60_000
const QUEUE_WINDOW_MS = 24 * 60 * 60_000
const RECHECK_WINDOW_MS = 14 * 24 * 60 * 60_000
const WAITING_WINDOW_MS = 30 * 24 * 60 * 60_000
const BLOCKED_NOTIFY_MS = 5 * 60_000
const QUEUE_RETRY_MS = 5 * 60_000
const FOLLOW_SLACK_MS = 10 * 60_000

const elapsed = (now: number, since: string | undefined) => {
  const at = Date.parse(since || '')
  return Number.isFinite(at) ? now - at : Infinity
}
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

function targetOwned(results: SeasonResults, target: LibraryTarget): boolean | null {
  const result = resultOf(results, target)
  if (!result) return null
  const releases = groupReleases(result, target)
  if (releases.length) return requestedEpisodesOwned(releases, target.episodes)
  if (target.episodes?.length && result.precise_part_ownership) return false
  const part = seasonPart(result, target.part)
  if (part) return part.holds(target.group)
  if (target.part && result.precise_part_ownership) return false
  return result.have.some(group => sameGroup(group, target.group))
}

const groupReleases = (result: ResultItem, target: LibraryTarget) =>
  (seasonPart(result, target.part)?.releases || [])
    .map(({ release }) => release)
    .filter(release => sameGroup(release.releaseGroup, target.group))

function targetMismatched(results: SeasonResults, target: LibraryTarget): boolean {
  const result = resultOf(results, target)
  const size = result && seasonPart(result, target.part)?.localSize
  if (!result || target.local_size === undefined || size === undefined || size === target.local_size) return false
  const mismatched = groupReleases(result, target).some(release => releaseOwnership(release) === 'mismatched')
  return mismatched && targetOwned(results, target) !== true
}

const sharesTarget = (left: LibraryTarget, right: LibraryTarget): boolean =>
  left.key === right.key &&
  left.season === right.season &&
  left.part === right.part &&
  sameGroup(left.group, right.group) &&
  (!left.episodes || !right.episodes || left.episodes.some(episode => right.episodes!.includes(episode)))

const STOPPED_PHASES: Partial<Record<DownloadPhase, true>> = { missing: true, error: true, unavailable: true }

/** When each download was first read as failed, gone from its client or saved under another address, by record ID. */
let stoppedSince: ReadonlyMap<string, number> = new Map()

function noteStopped({ downloads, unavailable_clients }: ProgressViews, now: number): void {
  // A client that does not answer says nothing new: its downloads show their last known phase and no client state.
  const unread = ({ record_id, client, state }: DownloadProgress) =>
    !state && unavailable_clients?.includes(client) && stoppedSince.has(record_id)
  stoppedSince = new Map(
    Object.values(downloads)
      .filter(view => STOPPED_PHASES[view.phase] || unread(view))
      .map(({ record_id }) => [record_id, stoppedSince.get(record_id) ?? now]),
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
    if (tracking.state === 'waiting' || tracking.state === 'imported' || tracking.state === 'mismatch') continue
    if (ageOf(record) > RECHECK_WINDOW_MS) continue
    if (unprovenNzb(record) && record.library.some(target => targetMismatched(bySeason, target))) {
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
}

export async function readArrQueue(instance: ArrInstance): Promise<ArrQueueItem[]> {
  const unknown = instance.kind === 'sonarr' ? 'includeUnknownSeriesItems' : 'includeUnknownMovieItems'
  const data = (await withArrApi(instance, base =>
    api(`${base}/queue?page=1&pageSize=1000&${unknown}=true`, instance.key, {}, instance.kind === 'sonarr'),
  )) as JsonObject
  const records: JsonObject[] = Array.isArray(data) ? data : Array.isArray(data?.records) ? data.records : []
  return records.map(record => {
    const messages = [
      ...(Array.isArray(record.statusMessages)
        ? record.statusMessages.flatMap((entry: JsonObject) => (Array.isArray(entry?.messages) ? entry.messages : []))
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
    }
  })
}

export function queueProblem(item: ArrQueueItem, appName: string): string | null {
  const state = item.state.toLowerCase()
  const stuck =
    state === 'importblocked' ||
    state === 'failedpending' ||
    state === 'failed' ||
    state === 'ignored' ||
    (state === 'importpending' && item.status.toLowerCase() !== 'ok' && item.messages.length > 0)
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

type ProgressViews = Pick<AllDownloadProgress, 'downloads' | 'unavailable_clients'>

export interface FollowDependencies {
  readProgress: (config: Config) => Promise<ProgressViews>
  readQueue: (instance: ArrInstance) => Promise<ArrQueueItem[]>
  requestScan: (instance: ArrInstance, itemId: number) => void
  notify: (config: Config, problem: ImportProblem) => Promise<boolean>
  scanRunning: () => boolean
  now?: () => number
}

const queueRetryAt = new Map<string, number>()
export function resetImportFollowRuntime(): void {
  queueRetryAt.clear()
  stoppedSince = new Map()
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

export function importsToFollow(now = Date.now()): boolean {
  const ageOf = releaseAges(now)
  return downloadRecords().some(record => {
    const tracking = record.import
    if (!tracking || record.state !== 'accepted') return false
    if (tracking.state === 'waiting') return elapsed(now, tracking.since) < WAITING_WINDOW_MS
    if (tracking.state === 'pending' || tracking.state === 'blocked')
      return Boolean(record.library?.length) && ageOf(record) < QUEUE_WINDOW_MS + FOLLOW_SLACK_MS
    return (
      (tracking.state === 'not_imported' || tracking.state === 'mismatch') &&
      !tracking.notified &&
      elapsed(now, tracking.since) < FOLLOW_SLACK_MS
    )
  })
}

/** Rescans are requested only after the ledger write, so a failed write never repeats them. */
export async function followImports(config: Config, dependencies: FollowDependencies): Promise<void> {
  const now = (dependencies.now || Date.now)()
  if (!importsToFollow(now)) return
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
  const scans: [ArrInstance, number][] = []
  const ageOf = releaseAges(now)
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
      if (ageOf(record) < QUEUE_WINDOW_MS) watched.push(record)
      else if (record.import!.state === 'pending')
        batch.updateImport(record, {
          state: 'not_imported',
          message: `${instance.name} did not import this download within a day.`,
        })
    }
    if (watched.length && (queueRetryAt.get(instance.id) || 0) <= now) watchedBy.set(instance, watched)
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
        if (problem && (tracking.state !== 'blocked' || tracking.message !== problem)) {
          batch.updateImport(record, {
            state: 'blocked',
            message: problem,
            rescans: undefined,
            rescan_at: undefined,
          })
          if (tracking.state !== 'blocked')
            log(
              'WARNING',
              `${instance.name} is not importing ${record.card?.title || record.source_hash.slice(0, 12)}: ${problem}`,
            )
        } else if (!problem && tracking.state === 'blocked') {
          batch.updateImport(record, { state: 'pending', message: undefined })
        }
        continue
      }
      if (elapsed(now, tracking.completed_at || tracking.since) < GRACE_MS) continue
      const age = ageOf(record)
      const rescan = (count: number) => {
        for (const itemId of new Set(
          record
            .library!.map(target => parseLibraryKey(target.key)?.itemId)
            .filter((id): id is number => id !== undefined),
        ))
          scans.push([instance, itemId])
        batch.updateImport(record, { rescans: count, rescan_at: new Date(now).toISOString() })
      }
      if (!tracking.rescans) rescan(1)
      else if (age > GIVE_UP_MS && tracking.rescans < 2) rescan(2)
      else if (age > GIVE_UP_MS && elapsed(now, tracking.rescan_at) > RESCAN_SETTLE_MS && !dependencies.scanRunning()) {
        const message = `${instance.name} is not handling this download and the library files did not change. Check that ${instance.name} watches the "${record.category}" category and can reach the download folder.`
        batch.updateImport(record, { state: 'not_imported', message })
        log(
          'WARNING',
          `Download finished but was not imported: ${record.card?.title || record.source_hash.slice(0, 12)} (${instance.name})`,
        )
      }
    }
  }

  batch.commit()
  for (const [instance, itemId] of scans) dependencies.requestScan(instance, itemId)

  if (!config.notify_enabled || !config.notify_import_problems || !config.webhook) return
  for (const record of downloadRecords()) {
    const tracking = record.import
    if (!tracking || tracking.notified) continue
    if (tracking.state !== 'blocked' && tracking.state !== 'not_imported' && tracking.state !== 'mismatch') continue
    if (elapsed(now, tracking.since) >= QUEUE_WINDOW_MS) continue
    if (tracking.state === 'blocked' && elapsed(now, tracking.since) < BLOCKED_NOTIFY_MS) continue
    const instance = instanceOfRecord(instances, record)
    const sent = await dependencies.notify(config, {
      title: record.card?.title || record.labels[0] || record.source_hash,
      season: record.card?.season ?? null,
      releaseGroup: record.card?.release_group || '',
      app: instance?.name || 'Sonarr or Radarr',
      state: tracking.state,
      message: tracking.message || '',
    })
    if (sent) updateDownloadImport(record.id, { notified: true })
  }
}
