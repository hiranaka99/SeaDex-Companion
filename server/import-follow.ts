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
  importTracks,
  updateDownloadImport,
  type ImportTrack,
  type ImportTracking,
  type LibraryTarget,
  type OwnedDownloadRecord,
} from './download-store.js'
import { listedHashes } from '../shared/download-plan.js'
import { releaseOwned, releaseOwnership, requestedEpisodesOwned } from '../shared/release-ownership.js'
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
const RESCAN_RETRY_MS = 5 * 60_000
const RESCAN_RETRY_MAX_MS = 60 * 60_000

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
    const key = seasonKey(item.library_key, item.season)
    if (!bySeason.has(key)) bySeason.set(key, item)
  }
  return bySeason
}
const resultOf = (results: SeasonResults, target: LibraryTarget) => results.get(seasonKey(target.key, target.season))

const MISMATCH_MESSAGE = 'The downloaded files are not the release SeaDex lists; their sizes differ.'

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

function targetOwned(results: SeasonResults, target: LibraryTarget, record: OwnedDownloadRecord): boolean | null {
  const result = resultOf(results, target)
  if (!result) return null
  const { listed, sent } = targetListings(result, target, record)
  if (!sent && !filesChanged(results, target)) return false
  if (target.episodes?.length && (listed.length || result.held_episodes || result.precise_part_ownership))
    return requestedEpisodesOwned(listed, target.episodes, heldEpisodes(result, target.group))
  if (listed.length) return listed.some(({ release }) => releaseOwned(release))
  const part = savedPart(result, target.part)
  if (part) return part.holds(target.group)
  if (target.part && result.precise_part_ownership) return false
  return result.have.some(group => sameGroup(group, target.group))
}

const carriesSource = (release: Release, { source_hash, source_alias }: OwnedDownloadRecord): boolean =>
  [...listedHashes(release), ...(release.private_sources || []).map(source => source.id)].some(
    id => id === source_hash || id === source_alias,
  )

/** SeaDex can list two releases of one group, so the others of the group count only once it no longer lists the one sent. */
function targetListings(result: ResultItem, target: LibraryTarget, record: OwnedDownloadRecord) {
  const ofGroup = partsOf(result, target)
    .flatMap(part => part.releases.map(({ release }) => ({ release, partEpisodes: part.sonarrEpisodes })))
    .filter(({ release }) => sameGroup(release.releaseGroup, target.group))
  const ofSource = ofGroup.filter(({ release }) => carriesSource(release, record))
  return ofSource.length ? { listed: ofSource, sent: true } : { listed: ofGroup, sent: false }
}

const heldEpisodes = (result: ResultItem, wanted: string): ReadonlySet<number> =>
  new Set(
    Object.entries(result.held_episodes || {}).flatMap(([group, episodes]) =>
      sameGroup(group, wanted) ? episodes : [],
    ),
  )

/** An old file of the group can stay for a requested episode while the others are imported, or for good. */
function newFilesDiffer(release: Release, target: LibraryTarget): boolean {
  if (!release.mismatched_sizes) return true
  return Object.entries(release.mismatched_sizes).some(
    ([episode, size]) =>
      (!target.episodes || target.episodes.includes(Number(episode))) && size !== target.mismatched_sizes?.[episode],
  )
}

function targetMismatched(results: SeasonResults, target: LibraryTarget, record: OwnedDownloadRecord): boolean {
  const result = resultOf(results, target)
  const size = localSizeOf(result, target)
  if (!result || target.local_size === undefined || size === undefined || size === target.local_size) return false
  const mismatched = targetListings(result, target, record).listed.some(
    ({ release }) => releaseOwnership(release) === 'mismatched' && newFilesDiffer(release, target),
  )
  return mismatched && targetOwned(results, target, record) !== true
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
 * Those that wait for the same episode cannot be judged before each of them had its time.
 */
export function releaseAges(now: number): (track: ImportTrack) => number {
  const bySeason = new Map<string, ImportTrack[]>()
  // A removed download still tells when it stopped holding back the others.
  for (const record of allDownloadRecords())
    if (record.state === 'accepted')
      for (const track of importTracks(record))
        for (const key of new Set(track.library.map(target => seasonKey(target.key, target.season))))
          addToList(bySeason, key, track)
  const finished = ({ since, completed_at }: ImportTracking) => elapsed(now, completed_at || since)
  return ({ record, library, tracking: own }) => {
    // Two stuck ones do not hold each other back, or neither would ever be judged once its queue entry is gone.
    const heldFor = ({ state }: ImportTracking) =>
      state === 'waiting' ? WAITING_WINDOW_MS : state === 'blocked' && own.state !== state ? QUEUE_WINDOW_MS : 0
    const age = ({ record: other, tracking }: ImportTrack) =>
      Math.max(
        0,
        finished(tracking) - heldFor(tracking),
        other.removed_at ? elapsed(now, other.removed_at) : 0,
        now - (stoppedSince.get(other.id) ?? now),
      )
    const others = library.flatMap(target =>
      (bySeason.get(seasonKey(target.key, target.season)) || []).filter(
        other => other.record.id !== record.id && other.library.some(each => sharesTarget(target, each)),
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

/** What the scan behind the results read, and from when on. */
export interface ScanReading {
  startedAt: number
  readTitle: (libraryKey: string) => boolean
}

export interface SettleOptions {
  rejectCandidate?: (sourceId: string, entryId: string) => boolean
  scan?: ScanReading
}

const rejectSaved = (sourceId: string, entryId: string) => rejectSearchCandidate(readOnlyConfig(), sourceId, entryId)

const rescanRead = ({ rescan_at, read_at }: ImportTracking): boolean =>
  Date.parse(read_at || '') >= Date.parse(rescan_at || '')

/** Only a scan that started after the rescan was asked for and read the title answers it; one can fail or miss an instance. */
const answersRescan = ({ library, tracking }: ImportTrack, { startedAt, readTitle }: ScanReading): boolean =>
  startedAt >= Date.parse(tracking.rescan_at || '') &&
  !rescanRead(tracking) &&
  library.every(target => readTitle(target.key))

/**
 * Counts as imported by an instance only once its library holds the release for every season it was sent for: the queue of Sonarr or
 * Radarr explains delays, but only the files prove the outcome. A mismatch is final.
 */
export function settleImports(
  results: ResultItem[],
  now = Date.now(),
  { rejectCandidate = rejectSaved, scan }: SettleOptions = {},
): number {
  let settled = 0
  const bySeason = seasonResults(results)
  const batch = beginLedgerBatch()
  const ageOf = releaseAges(now)
  for (const track of downloadRecords().flatMap(importTracks)) {
    const { record, library, tracking } = track
    if (!library.length) continue
    if (tracking.state === 'imported' || tracking.state === 'mismatch') continue
    if (scan && answersRescan(track, scan))
      batch.updateImport(track, { read_at: new Date(scan.startedAt).toISOString() })
    // A download can finish, be imported and leave its client between two reads.
    const leftUnseen = tracking.state === 'waiting' && record.last_phase === 'missing'
    if (tracking.state === 'waiting' && !leftUnseen) continue
    if (leftUnseen && !library.some(target => filesChanged(bySeason, target))) continue
    if (ageOf(track) > RECHECK_WINDOW_MS) continue
    if (!leftUnseen && unprovenNzb(record) && library.some(target => targetMismatched(bySeason, target, record))) {
      try {
        if (record.entry_id && !rejectCandidate(record.source_hash, record.entry_id))
          log('INFO', 'The search result of a mismatched download is no longer known; nothing to reject')
      } catch (error) {
        log('WARNING', `Could not reject the search result of a mismatched download: ${errorMessage(error)}`)
        continue
      }
      batch.updateImport(track, {
        state: 'mismatch',
        message: MISMATCH_MESSAGE,
        notified: undefined,
        rescans: undefined,
        rescan_at: undefined,
        read_at: undefined,
      })
      log(
        'WARNING',
        `Downloaded files are not the listed release: ${record.card?.title || record.labels[0] || record.source_hash.slice(0, 12)}${record.card?.release_group ? ` [${record.card.release_group}]` : ''}`,
      )
      continue
    }
    const known = library
      .map(target => targetOwned(bySeason, target, record))
      .filter((owned): owned is boolean => owned !== null)
    if (!known.length || !known.every(Boolean)) continue
    batch.updateImport(track, { state: 'imported', message: undefined })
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
    const records: JsonObject[] = Array.isArray(data?.records) ? data.records : []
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
/** When unanswered rescans are asked for again, together, and the wait that set it. */
let rescanRetry = { at: 0, wait: 0 }
/** Problems Discord took, for when the ledger cannot save it. */
const reported = new Set<string>()
export function resetImportFollowRuntime(): void {
  queueRetryAt.clear()
  rescanRetry = { at: 0, wait: 0 }
  reported.clear()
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

function instanceOfTrack(instances: ArrInstance[], { library }: ImportTrack): ArrInstance | undefined {
  const target = parseLibraryKey(library[0]?.key || '')
  return target ? instances.find(instance => instance.id === target.instanceId) : undefined
}

const problemKey = ({ record, instanceId, tracking }: ImportTrack): string =>
  JSON.stringify([record.id, instanceId, tracking.state, tracking.since])

type ProblemTracking = ImportTracking & { state: ImportProblem['state'] }

const problemToReport = (tracking: ImportTracking, now: number): tracking is ProblemTracking =>
  (tracking.state === 'blocked' || tracking.state === 'not_imported' || tracking.state === 'mismatch') &&
  !tracking.notified &&
  elapsed(now, tracking.since) < QUEUE_WINDOW_MS

const reportsProblems = (config: Config, now: number): boolean =>
  Boolean(config.notify_enabled && config.notify_import_problems && config.webhook) &&
  waitOver(now, notifyRetryAt, NOTIFY_RETRY_MS)

export function importsToFollow(config: Config, now = Date.now()): boolean {
  const instances = configuredArrInstances(config)
  const reporting = reportsProblems(config, now)
  const ageOf = releaseAges(now)
  const accepted = downloadRecords().filter(record => record.state === 'accepted')
  return accepted.flatMap(importTracks).some(track => {
    const { library, tracking } = track
    if (tracking.state === 'waiting') return elapsed(now, tracking.since) < WAITING_WINDOW_MS
    if (tracking.state === 'pending')
      return Boolean(instanceOfTrack(instances, track)) && ageOf(track) < RECHECK_WINDOW_MS
    if (tracking.state === 'blocked' && library.length && ageOf(track) < QUEUE_WINDOW_MS) return true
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
  const tracks = downloadRecords()
    .flatMap(importTracks)
    .filter(({ library }) => library.length)
  const open = tracks.filter(({ tracking }) => tracking.state === 'pending' || tracking.state === 'blocked')
  const batch = beginLedgerBatch()
  const ageOf = releaseAges(now)
  const requestRescan = (instance: ArrInstance, { library }: ImportTrack) => {
    const itemIds = library.flatMap(target => parseLibraryKey(target.key)?.itemId ?? [])
    for (const itemId of new Set(itemIds)) dependencies.requestScan(instance, itemId)
  }
  const rescanned = { rescan_at: new Date(now).toISOString() }
  const rescan = (instance: ArrInstance, track: ImportTrack) =>
    batch.updateImport(track, { ...rescanned, rescans: (track.tracking.rescans || 0) + 1 }, () =>
      requestRescan(instance, track),
    )
  const rescanOver = (tracking: ImportTracking) =>
    elapsed(now, tracking.rescan_at) > RESCAN_SETTLE_MS && !dependencies.scanRunning()
  const rescanDone = (tracking: ImportTracking) => rescanOver(tracking) && rescanRead(tracking)
  const retryDue = waitOver(now, rescanRetry.at, rescanRetry.wait)
  let unanswered = false
  let repeated = false
  const repeatUnanswered = (instance: ArrInstance, track: ImportTrack) => {
    if (rescanRead(track.tracking)) return
    unanswered = true
    if (!retryDue || !rescanOver(track.tracking)) return
    batch.updateImport(track, rescanned, () => {
      repeated = true
      requestRescan(instance, track)
    })
  }
  for (const track of tracks) {
    const { record, tracking } = track
    if (tracking.state !== 'waiting' || record.last_phase !== 'missing') continue
    if (elapsed(now, tracking.since) >= WAITING_WINDOW_MS) continue
    const instance = instanceOfTrack(instances, track)
    if (!instance || now - (stoppedSince.get(record.id) ?? now) < GRACE_MS) continue
    if (tracking.rescans) repeatUnanswered(instance, track)
    else rescan(instance, track)
  }
  const byInstance = new Map<ArrInstance, ImportTrack[]>()
  for (const track of open) {
    const instance = instanceOfTrack(instances, track)
    if (!instance) continue
    addToList(byInstance, instance, track)
  }
  const watchedBy = new Map<ArrInstance, ImportTrack[]>()
  for (const [instance, tracks] of byInstance) {
    const watched: ImportTrack[] = []
    for (const track of tracks) {
      const { tracking } = track
      const age = ageOf(track)
      if (age < QUEUE_WINDOW_MS) watched.push(track)
      else if (tracking.state === 'pending' && age < RECHECK_WINDOW_MS) {
        if (age - elapsed(now, tracking.rescan_at) < QUEUE_WINDOW_MS) rescan(instance, track)
        else if (rescanDone(tracking))
          batch.updateImport(track, {
            state: 'not_imported',
            message: `${instance.name} did not import this download within a day.`,
          })
        else repeatUnanswered(instance, track)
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
    for (const track of watched) {
      const { record, tracking } = track
      const item = record.native_id ? queued.get(record.native_id.toLowerCase()) : undefined
      if (item) {
        const problem = queueProblem(item, instance.name)
        const newlyBlocked = tracking.state !== 'blocked'
        if (problem && (newlyBlocked || !tracking.rescan_at || tracking.message !== problem)) {
          // Sonarr also blocks a season pack for the episodes that were not requested, once it has imported the others,
          // and the pack can have been blocked for another reason until then.
          batch.updateImport(track, { state: 'blocked', message: problem, rescans: undefined, ...rescanned }, () => {
            requestRescan(instance, track)
            if (newlyBlocked)
              log(
                'WARNING',
                `${instance.name} is not importing ${record.card?.title || record.source_hash.slice(0, 12)}: ${problem}`,
              )
          })
        } else if (problem) {
          repeatUnanswered(instance, track)
        } else if (!newlyBlocked) {
          batch.updateImport(track, { state: 'pending', message: undefined })
        }
        continue
      }
      if (elapsed(now, tracking.completed_at || tracking.since) < GRACE_MS) continue
      const age = ageOf(track)
      if (!tracking.rescans || (age > GIVE_UP_MS && tracking.rescans < 2)) rescan(instance, track)
      else if (age > GIVE_UP_MS && rescanDone(tracking)) {
        const message = `${instance.name} is not handling this download and the library files did not change. Check that ${instance.name} watches the "${record.category}" category and can reach the download folder.`
        batch.updateImport(track, { state: 'not_imported', message }, () =>
          log(
            'WARNING',
            `Download finished but was not imported: ${record.card?.title || record.source_hash.slice(0, 12)} (${instance.name})`,
          ),
        )
      } else repeatUnanswered(instance, track)
    }
  }

  batch.commit()
  if (!unanswered) rescanRetry = { at: 0, wait: 0 }
  else if (repeated) {
    const wait = Math.min(Math.max(rescanRetry.wait * 2, RESCAN_RETRY_MS), RESCAN_RETRY_MAX_MS)
    rescanRetry = { at: now + wait, wait }
  }

  if (!reportsProblems(config, now)) return
  for (const track of downloadRecords().flatMap(importTracks)) {
    const { record, tracking } = track
    if (!problemToReport(tracking, now)) continue
    if (tracking.state === 'blocked' && (elapsed(now, tracking.since) < BLOCKED_NOTIFY_MS || !rescanDone(tracking)))
      continue
    const instance = instanceOfTrack(instances, track)
    const problem = problemKey(track)
    const sent =
      reported.has(problem) ||
      (await dependencies.notify(config, {
        title: record.card?.title || record.labels[0] || record.source_hash,
        season: record.card?.season ?? null,
        releaseGroup: record.card?.release_group || '',
        app: instance?.name || 'Sonarr or Radarr',
        state: tracking.state,
        message: tracking.message || '',
      }))
    if (!sent) {
      notifyRetryAt = now + NOTIFY_RETRY_MS
      continue
    }
    reported.add(problem)
    updateDownloadImport(record.id, { notified: true }, track)
    reported.delete(problem)
  }
}
