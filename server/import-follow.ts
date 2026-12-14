import { api } from './http.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import { withArrApi } from './library.js'
import { configuredArrInstances, parseLibraryKey, type ArrInstance } from '../shared/arr-instances.js'
import { readOnlyConfig } from './config.js'
import {
  beginLedgerBatch,
  downloadRecords,
  updateDownloadImport,
  type LibraryTarget,
  type OwnedDownloadRecord,
} from './download-store.js'
import { releaseOwnership, requestedEpisodesOwned } from '../shared/release-ownership.js'
import { sameGroup, seasonPart } from '../shared/season-parts.js'
import { rejectSearchCandidate } from './usenet-search.js'
import type { Config, JsonObject, ResultItem } from './types.js'
import { addToList } from '../shared/maps.js'

/** Time Sonarr or Radarr gets to notice a finished download before its absence from the queue means anything. */
const GRACE_MS = 2 * 60_000
/** Without a queue entry or a library change after this long, the download is reported as not imported. */
const GIVE_UP_MS = 20 * 60_000
/** A requested library rescan gets this long to finish before its outcome is relied on. */
const RESCAN_SETTLE_MS = 3 * 60_000
/** The queue of Sonarr or Radarr is watched this long after a download finishes. */
const QUEUE_WINDOW_MS = 24 * 60 * 60_000
/** Later scans can still confirm an import this long after a download finished. */
const RECHECK_WINDOW_MS = 14 * 24 * 60 * 60_000
/** A download that never finishes is not polled forever. */
const WAITING_WINDOW_MS = 30 * 24 * 60 * 60_000
/** Sonarr and Radarr show passing warnings while they unpack and copy; only a lasting one is worth a notification. */
const BLOCKED_NOTIFY_MS = 5 * 60_000
const QUEUE_RETRY_MS = 5 * 60_000
const FOLLOW_SLACK_MS = 10 * 60_000

const elapsed = (now: number, since: string | undefined) => {
  const at = Date.parse(since || '')
  return Number.isFinite(at) ? now - at : Infinity
}
/** Scan results by library title and season; the first result of a season is the one that counts. */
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

/** Whether the library now holds the release a download was sent for; null when the season is not in the results. */
function targetOwned(results: SeasonResults, target: LibraryTarget): boolean | null {
  const result = resultOf(results, target)
  if (!result) return null
  // A group can list several releases for one part; holding any of them is an import of the group's files.
  const releases = groupReleases(result, target)
  if (releases.length) return requestedEpisodesOwned(releases, target.episodes)
  if (target.episodes?.length && result.precise_part_ownership) return false
  // The recommendation changed since the download was sent; the files themselves still tell. A season without the
  // part, such as one whose match needs review, tells by the season's groups, unless they are named per part.
  const part = seasonPart(result, target.part)
  if (part) return part.holds(target.group)
  if (target.part && result.precise_part_ownership) return false
  return result.have.some(group => sameGroup(group, target.group))
}

/** The releases the target's group lists for the target's part. */
const groupReleases = (result: ResultItem, target: LibraryTarget) =>
  (seasonPart(result, target.part)?.releases || [])
    .map(({ release }) => release)
    .filter(release => sameGroup(release.releaseGroup, target.group))

/**
 * Whether the library now holds files under the target's group whose sizes differ from the listed release,
 * and those files arrived after the download was sent. A scan of other titles keeps this season's earlier
 * result, and the library may have held another release of the group before: an unchanged size is neither.
 * Without both sizes of the part, new files cannot be told from old ones.
 */
function targetMismatched(results: SeasonResults, target: LibraryTarget): boolean {
  const result = resultOf(results, target)
  const size = result && seasonPart(result, target.part)?.localSize
  if (!result || target.local_size === undefined || size === undefined || size === target.local_size) return false
  const mismatched = groupReleases(result, target).some(release => releaseOwnership(release) === 'mismatched')
  return mismatched && targetOwned(results, target) !== true
}

/** An NZB a Prowlarr search found and could not prove byte for byte; only such a candidate is learned from. */
const unprovenNzb = (record: OwnedDownloadRecord) =>
  record.provider === 'prowlarr' && record.proof !== undefined && record.proof !== 'exact'

export interface SettleDependencies {
  /** Marks the NZB a download was sent with as not the listed release; false when the finder does not know it. */
  rejectCandidate: (sourceId: string, entryId: string) => boolean
}

const settleDefaults: SettleDependencies = {
  rejectCandidate: (sourceId, entryId) => rejectSearchCandidate(readOnlyConfig(), sourceId, entryId),
}

/**
 * Called with every new set of scan results. A finished download counts as imported once the
 * library holds its release for every season it was sent for. This is the only way an import is
 * confirmed: the queue of Sonarr or Radarr can explain a delay, but only the files prove the outcome.
 *
 * An unproven NZB whose files arrive with other sizes than the listed release is a mismatch: its
 * candidate is rejected so the finder tries another one, and the download is reported once. A
 * mismatch is final; later scans leave it as it is.
 *
 * The import states a call settles are written to the ledger together, once.
 */
export function settleImports(
  results: ResultItem[],
  now = Date.now(),
  dependencies: SettleDependencies = settleDefaults,
): number {
  let settled = 0
  const bySeason = seasonResults(results)
  const batch = beginLedgerBatch()
  for (const record of downloadRecords()) {
    const tracking = record.import
    if (!tracking || !record.library?.length) continue
    if (tracking.state === 'waiting' || tracking.state === 'imported' || tracking.state === 'mismatch') continue
    if (elapsed(now, tracking.completed_at || tracking.since) > RECHECK_WINDOW_MS) continue
    if (unprovenNzb(record) && record.library.some(target => targetMismatched(bySeason, target))) {
      try {
        // A record without an entry ID names no candidate; the download is still reported.
        if (record.entry_id && !dependencies.rejectCandidate(record.source_hash, record.entry_id))
          log('INFO', 'The search result of a mismatched download is no longer known; nothing to reject')
      } catch (error) {
        // Left as it is, so the next scan tries again rather than settling without the rejection.
        log('WARNING', `Could not reject the search result of a mismatched download: ${errorMessage(error)}`)
        continue
      }
      batch.updateImport(record.id, {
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
    batch.updateImport(record.id, { state: 'imported', message: undefined })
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

/** The download queue of one Sonarr or Radarr instance, including downloads it could not match to a title. */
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

/** The reason a queued download is not being imported, in the app's own words; null while it is still on its way. */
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

export interface FollowDependencies {
  /** Reads the download clients, which records the moment a download finishes. */
  readProgress: (config: Config) => Promise<unknown>
  readQueue: (instance: ArrInstance) => Promise<ArrQueueItem[]>
  /** Asks for a rescan of one library title so its new files are seen. */
  requestScan: (instance: ArrInstance, itemId: number) => void
  notify: (config: Config, problem: ImportProblem) => Promise<boolean>
  scanRunning: () => boolean
  now?: () => number
}

const queueRetryAt = new Map<string, number>()
export function resetImportFollowRuntime(): void {
  queueRetryAt.clear()
}

/** A queue by lowercase download ID; the first entry of an ID is the one that counts. */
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

/** Whether any download still needs the periodic check. */
export function importsToFollow(now = Date.now()): boolean {
  return downloadRecords().some(record => {
    const tracking = record.import
    if (!tracking || record.state !== 'accepted') return false
    if (tracking.state === 'waiting') return elapsed(now, record.added_at) < WAITING_WINDOW_MS
    // The slack lets an overdue wait be closed and a fresh problem be reported once.
    if (tracking.state === 'pending' || tracking.state === 'blocked')
      return elapsed(now, tracking.completed_at || tracking.since) < QUEUE_WINDOW_MS + FOLLOW_SLACK_MS
    return (
      (tracking.state === 'not_imported' || tracking.state === 'mismatch') &&
      !tracking.notified &&
      elapsed(now, tracking.since) < FOLLOW_SLACK_MS
    )
  })
}

/**
 * One periodic check. It never changes anything in Sonarr, Radarr, or a download client:
 * it reads their state, asks for a library rescan when a finished download has left the queue,
 * and records why an import is stuck.
 *
 * What the pass learns is written to the ledger once, and the rescans it decided on are requested
 * only after that write: a pass whose write fails requests none, and the next pass decides again.
 */
export async function followImports(config: Config, dependencies: FollowDependencies): Promise<void> {
  const now = (dependencies.now || Date.now)()
  if (!importsToFollow(now)) return
  try {
    await dependencies.readProgress(config)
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
  // What the queue pass learns is written to the ledger together, once, before any problem is notified.
  const batch = beginLedgerBatch()
  // Requested once the ledger records them, so a failed write never repeats a rescan on the next pass.
  const scans: [ArrInstance, number][] = []
  const byInstance = new Map<ArrInstance, OwnedDownloadRecord[]>()
  for (const record of open) {
    const instance = instanceOfRecord(instances, record)
    if (!instance) continue
    addToList(byInstance, instance, record)
  }
  // The downloads each instance still has in its queue window; the instances with any are read together.
  const watchedBy = new Map<ArrInstance, OwnedDownloadRecord[]>()
  for (const [instance, records] of byInstance) {
    const watched: OwnedDownloadRecord[] = []
    for (const record of records) {
      if (elapsed(now, record.import!.completed_at || record.import!.since) < QUEUE_WINDOW_MS) watched.push(record)
      else if (record.import!.state === 'pending')
        batch.updateImport(record.id, {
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
          batch.updateImport(record.id, {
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
          batch.updateImport(record.id, { state: 'pending', message: undefined })
        }
        continue
      }
      const age = elapsed(now, tracking.completed_at || tracking.since)
      if (age < GRACE_MS) continue
      const rescan = (count: number) => {
        for (const itemId of new Set(
          record
            .library!.map(target => parseLibraryKey(target.key)?.itemId)
            .filter((id): id is number => id !== undefined),
        ))
          scans.push([instance, itemId])
        batch.updateImport(record.id, { rescans: count, rescan_at: new Date(now).toISOString() })
      }
      // The download left the queue: either it was imported or the app gave up on it. The library tells which.
      if (!tracking.rescans) rescan(1)
      else if (age > GIVE_UP_MS && tracking.rescans < 2) rescan(2)
      else if (age > GIVE_UP_MS && elapsed(now, tracking.rescan_at) > RESCAN_SETTLE_MS && !dependencies.scanRunning()) {
        const message = `${instance.name} is not handling this download and the library files did not change. Check that ${instance.name} watches the "${record.category}" category and can reach the download folder.`
        batch.updateImport(record.id, { state: 'not_imported', message })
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
