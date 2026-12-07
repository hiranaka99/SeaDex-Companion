import { rowKey } from '../../shared/ids.js'
import * as api from './api.js'
import { isCancelable, movingPhase, revisionBefore, type DownloadProgress } from '../../shared/download-contracts.js'
import type { ActiveDownloads } from '../../shared/contracts.js'
import { normalizeTorrentPath, planTorrents } from '../../shared/download-plan.js'
import { liveEvents, type LiveEvents } from './live-events.js'
import { whenShownAfter } from './visible-poll.js'
import type { ResultItem } from './types.js'

/** Attach records only where their source and effective file scope still cover the recommendation. */
export function currentDownloadAssociations(
  progress: DownloadProgress,
  seasons: ResultItem[],
): DownloadProgress['associations'] {
  const seen = new Set<string>()
  const scope = progress.scope && new Set(progress.scope.map(normalizeTorrentPath))
  return progress.associations.filter(ref => {
    const id = rowKey(ref)
    if (seen.has(id)) return false
    seen.add(id)
    const release = seasons.find(season => season.key === ref.key)?.releases[ref.release]
    if (!release) return false
    // A private-tracker release has no hash; its downloads carry the release's file-list identity instead.
    const privateIds = new Set((release.private_sources || []).map(source => source.id))
    if (progress.protocol === 'usenet')
      return (
        release.info_hashes.some(hash => hash.toLowerCase() === progress.source_hash.toLowerCase()) ||
        privateIds.has(progress.source_hash)
      )
    if (progress.source_alias && privateIds.has(progress.source_alias)) {
      const wanted = (release.selected_files || []).map(normalizeTorrentPath)
      return !scope || (wanted.length > 0 && wanted.every(name => scope.has(name)))
    }
    const source = planTorrents([{ release, category: progress.category }]).find(
      source => source.hash === progress.source_hash.toLowerCase(),
    )
    if (!source) return false
    return (
      !scope ||
      Boolean(source.selectedFiles?.length && source.selectedFiles.every(name => scope.has(normalizeTorrentPath(name))))
    )
  })
}

/** Progress rows by the season key they are associated with; a row associated with several seasons is in each. */
export type DownloadsBySeason = ReadonlyMap<string, readonly DownloadProgress[]>

/** Indexes progress rows by the season keys of their associations, each row once per season. */
export function indexDownloadsBySeason(records: Record<string, DownloadProgress>): DownloadsBySeason {
  const index = new Map<string, DownloadProgress[]>()
  for (const item of Object.values(records))
    for (const key of new Set(item.associations.map(ref => ref.key))) {
      const list = index.get(key)
      if (list) list.push(item)
      else index.set(key, [item])
    }
  return index
}

/** One control sent and not yet answered: what it is expected to leave the download as (undefined: removed). */
interface PendingControl {
  expected: DownloadProgress | undefined
}
/** The unanswered controls of one download, and what it falls back to if they all fail. */
interface Controls {
  /** Oldest first; the newest is what the download shows. */
  pending: PendingControl[]
  /** The download before its first control, then as each control answered since. */
  confirmed: DownloadProgress | undefined
}

/**
 * The downloads one tab follows: their progress, read by polling or taken from the event stream, and the controls
 * that pause, resume or remove them. Each member is described where `createDownloadStore` defines it.
 */
export interface DownloadStore {
  getDownloadSnapshot(this: void): Record<string, DownloadProgress>
  getDownloadsBySeason(this: void): DownloadsBySeason
  hasCancelableDownload(this: void): boolean
  getUnavailableClients(this: void): api.AllDownloadProgress['unavailable_clients']
  downloadsLoaded(this: void): boolean
  refreshDownloads(this: void): Promise<void>
  observeActiveDownloads(this: void, active: ActiveDownloads | undefined): void
  subscribeDownloads(this: void, listener: () => void): () => void
  reloadDownloads(this: void): Promise<void>
  controlDownload(this: void, recordId: string, action: api.DownloadAction, deleteFiles?: boolean): Promise<void>
}

/**
 * A download store that follows the server's event stream `events`. The tab has one (below); a test makes its own over
 * an event client of its own.
 */
export function createDownloadStore(events: LiveEvents = liveEvents): DownloadStore {
  const listeners = new Set<() => void>()
  let snapshot: Record<string, DownloadProgress> = {}
  let bySeason: DownloadsBySeason = new Map()
  let cancelable = false
  let unavailableClients: api.AllDownloadProgress['unavailable_clients']
  /** Whether the server has answered a progress read yet; until then the store knows nothing, not that nothing runs. */
  let loaded = false
  /** The answer the snapshot was built from, to tell a changed answer from a repeated one. */
  let serialized = ''
  /** Each record as last answered, so a record that did not change keeps its object. */
  let serializedRecords = new Map<string, string>()
  /**
   * The ledger revision the last read answered with. Reading saves the phases it saw, which moves the ledger, so a
   * status naming this revision reports the store's own read, not a change to read again.
   */
  let readRevision: string | undefined
  /** Cancels the wait for the next read; undefined while a read is on its way, nothing polls, or polling is parked. */
  let cancelWait: (() => void) | undefined
  let polling = false
  /** Set while the event stream carries progress and polling waits for it to drop; see `followStream`. */
  let parked = false
  /** Stops following the event stream; set while the store has readers. */
  let stopEvents: (() => void) | undefined
  let generation = 0
  let pending: Promise<void> | undefined
  /**
   * The downloads with a control still unanswered. A read answered meanwhile may have seen the client before the
   * control reached it, so these downloads keep showing what their newest control is expected to leave.
   */
  const controlling = new Map<string, Controls>()
  /** The newest unanswered control of a download, which is what it shows. */
  const newestControl = (controls: Controls): PendingControl | undefined =>
    controls.pending[controls.pending.length - 1]
  const emit = () => {
    for (const listener of listeners) listener()
  }

  /** Progress rows keyed by download record_id. */
  const getDownloadSnapshot = () => snapshot
  /** The snapshot's rows by season key, built once per snapshot; the same object until the snapshot changes. */
  const getDownloadsBySeason = () => bySeason
  /** Whether any download could be cancelled: a primitive, so a progress-only update changes nothing for its readers. */
  const hasCancelableDownload = () => cancelable
  /**
   * The download clients the last answer could not reach. A change to them alone still notifies subscribers, but no
   * card's downloads change with it, so no card re-renders: a reader that shows them must read them here.
   */
  const getUnavailableClients = () => unavailableClients
  /** Whether the snapshot holds a server answer, so an empty snapshot means no downloads rather than none read yet. */
  const downloadsLoaded = () => loaded

  /**
   * Takes every download's progress, as a read answers it or a `downloads` event carries it. Every card reads the
   * snapshot, so an unchanged answer keeps the same object and renders nothing, and a record whose answer did not change
   * keeps its object, so only the cards it belongs to see a change. Progress of an earlier ledger revision than the store
   * last took is dropped: a `downloads` event read before a read the store already took would undo what that read saw.
   */
  function takeProgress(all: api.AllDownloadProgress): void {
    if (all.revision && readRevision && revisionBefore(all.revision, readRevision)) return
    loaded = true
    if (all.revision) readRevision = all.revision
    const next = JSON.stringify([all.downloads, all.unavailable_clients])
    if (next === serialized) return
    serialized = next
    const records: Record<string, DownloadProgress> = {}
    const answered = new Map<string, string>()
    for (const [id, item] of Object.entries(all.downloads)) {
      const text = JSON.stringify(item)
      answered.set(id, text)
      records[id] = serializedRecords.get(id) === text && snapshot[id] ? snapshot[id] : item
    }
    for (const [id, controls] of controlling) {
      if (!(id in records)) continue
      const expected = newestControl(controls)?.expected
      if (expected) records[id] = expected
      else delete records[id]
      // Not remembered as answered, so the read after the control replaces the guess.
      answered.delete(id)
    }
    serializedRecords = answered
    snapshot = records
    bySeason = indexDownloadsBySeason(records)
    cancelable = Object.values(records).some(isCancelable)
    unavailableClients = all.unavailable_clients
    emit()
  }

  function refreshDownloads(): Promise<void> {
    if (pending) return pending
    const current = generation
    const request = api
      .getAllDownloadProgress()
      .then(all => {
        if (current === generation) takeProgress(all)
      })
      .finally(() => {
        if (pending === request) pending = undefined
      })
    pending = request
    return request
  }

  /** The pace while a download moves, so its progress shows as it goes. */
  const POLL_MS = 3000
  /** The pace while nothing moves; the status poll wakes the store as soon as a download is sent or changes. */
  const IDLE_POLL_MS = 30_000

  /** The downloads the last status poll reported, if one did. */
  let reported: ActiveDownloads | undefined
  /** Set when the status asked for a read while one was already on its way: the next read follows at once. */
  let wakeRequested = false

  /** Whether a download is on its way, as the status reports it or as the last read showed it. */
  const anythingMoving = (): boolean =>
    (reported?.count ?? 0) > 0 || Object.values(snapshot).some(item => movingPhase(item.phase))

  const pollDelay = () => (anythingMoving() ? POLL_MS : IDLE_POLL_MS)

  /**
   * Reads now, then waits for the next read. The first read goes ahead even in the background, so a tab opened there is
   * ready when it is shown; after it, a hidden page leaves no timer waiting and reads as soon as it is shown again.
   * While the event stream is connected the next read waits for it to drop instead (`parked`).
   */
  function schedule(): void {
    cancelWait = undefined
    void refreshDownloads()
      .catch(() => {})
      .finally(() => {
        if (!listeners.size) {
          polling = false
          return
        }
        if (events.connected()) {
          parked = true
          return
        }
        // A wake for the revision this read answered with was a wake for this read.
        const delay = wakeRequested && reported?.revision !== readRevision ? 0 : pollDelay()
        wakeRequested = false
        cancelWait = whenShownAfter(delay, schedule)
      })
  }

  /**
   * Takes the downloads a status poll or event reports. A changed ledger (a download sent, finished or removed, from any
   * tab) is read at once, unless the store's own last read or `downloads` event made the change, as is a download
   * reported active while the store polls at its idle pace. While the event stream carries progress, only a changed
   * ledger is read, once.
   */
  function observeActiveDownloads(active: ActiveDownloads | undefined): void {
    if (!active) return
    const changed = reported !== undefined && reported.revision !== active.revision && active.revision !== readRevision
    const quickening = active.count > 0 && !anythingMoving()
    reported = active
    if (parked) {
      // The stream carries progress while a download is on its way; a change it does not carry, such as a download
      // removed in another tab, is read once.
      if (changed) void refreshDownloads().catch(() => {})
      return
    }
    if (!polling || !(changed || quickening)) return
    if (cancelWait === undefined) {
      // A read is on its way and may predate the change.
      wakeRequested = true
      return
    }
    cancelWait()
    schedule()
  }

  /**
   * Follows the event stream while the store has readers: each `downloads` event is taken as a read's answer, polling
   * is parked while the stream is connected, and a stream that drops is followed by a read at once and polling as
   * before. Returns the function that stops following it.
   */
  function followStream(): () => void {
    const stopProgress = events.subscribe('downloads', takeProgress)
    const stopConnection = events.subscribeConnection(() => {
      if (events.connected()) {
        if (cancelWait === undefined) return
        cancelWait()
        cancelWait = undefined
        parked = true
      } else if (parked) {
        parked = false
        schedule()
      }
    })
    return () => {
      stopConnection()
      stopProgress()
    }
  }

  function subscribeDownloads(listener: () => void): () => void {
    listeners.add(listener)
    stopEvents ??= followStream()
    if (!polling) {
      polling = true
      schedule()
    }
    return () => {
      if (!listeners.delete(listener) || listeners.size) return
      stopEvents?.()
      stopEvents = undefined
      if (parked) {
        parked = false
        polling = false
      } else if (cancelWait !== undefined) {
        cancelWait()
        cancelWait = undefined
        polling = false
      }
    }
  }

  /** Force a fresh read of the server snapshot after a command completes. */
  async function reloadDownloads(): Promise<void> {
    discardReads()
    api.invalidateDownloadProgress()
    await refreshDownloads().catch(() => {})
  }

  /** Progress reads begun before now answer for a client state a command may have changed, so their answers are dropped. */
  function discardReads(): void {
    generation += 1
    pending = undefined
  }

  /**
   * Puts one download into the snapshot, or takes it out, and tells every reader. `answered` is the server's own view,
   * kept as the record's last answer; a guess is not, so the next read replaces it even when that read did not change.
   */
  function patchDownload(recordId: string, view: DownloadProgress | undefined, answered: boolean): void {
    const records = { ...snapshot }
    if (view) records[recordId] = view
    else delete records[recordId]
    snapshot = records
    bySeason = indexDownloadsBySeason(records)
    cancelable = Object.values(records).some(isCancelable)
    // The next read is taken in full, so an answer repeating the one before the patch still corrects it.
    serialized = ''
    if (view && answered) serializedRecords.set(recordId, JSON.stringify(view))
    else serializedRecords.delete(recordId)
    emit()
  }

  /** The download as a control is expected to leave it; none once it is removed. */
  function expectedAfter(view: DownloadProgress, action: api.DownloadAction): DownloadProgress | undefined {
    if (action === 'remove') return undefined
    const pause = action === 'pause'
    return {
      ...view,
      phase: pause ? 'paused' : 'downloading',
      speed: pause ? 0 : view.speed,
      capabilities: { ...view.capabilities, pause: !pause, resume: pause },
    }
  }

  /**
   * Pauses, resumes or removes one download. The card shows the expected result at once; the store then adopts the
   * download as the server answers with it, or puts the download back as it was and rejects when the control failed.
   * While a newer control of the same download is unanswered, the card keeps showing that one: an older control's
   * answer or failure only changes what the download falls back to.
   */
  async function controlDownload(recordId: string, action: api.DownloadAction, deleteFiles = false): Promise<void> {
    const previous = snapshot[recordId]
    discardReads()
    let control: PendingControl | undefined
    if (previous) {
      control = { expected: expectedAfter(previous, action) }
      const controls = controlling.get(recordId) ?? { pending: [], confirmed: previous }
      controls.pending.push(control)
      controlling.set(recordId, controls)
      patchDownload(recordId, control.expected, false)
    }
    let result: api.DownloadControlResult
    try {
      result = await api.controlDownload(recordId, action, deleteFiles)
    } catch (error) {
      settleControl(recordId, control, undefined)
      throw error
    }
    settleControl(recordId, control, { download: result.download ?? undefined })
  }

  /**
   * Ends one control: `answer` holds the download as the server answered, none when the control failed. The download
   * shows the newest control still unanswered, or else the last answer, or as it was before its controls.
   */
  function settleControl(
    recordId: string,
    control: PendingControl | undefined,
    answer: { download: DownloadProgress | undefined } | undefined,
  ): void {
    discardReads()
    const controls = control && controlling.get(recordId)
    if (!control || !controls) {
      // Nothing was shown ahead of the answer, so there is nothing to put back.
      if (answer) patchDownload(recordId, answer.download, true)
      return
    }
    const newest = newestControl(controls) === control
    controls.pending.splice(controls.pending.indexOf(control), 1)
    if (answer) controls.confirmed = answer.download
    const next = newestControl(controls)
    if (next) {
      // Only this download changes; whatever else the store learned meanwhile stays.
      if (newest) patchDownload(recordId, next.expected, false)
      return
    }
    controlling.delete(recordId)
    patchDownload(recordId, controls.confirmed, answer !== undefined)
  }

  if (typeof window !== 'undefined')
    window.addEventListener(api.DOWNLOAD_PROGRESS_INVALIDATED_EVENT, () => {
      generation += 1
      pending = undefined
      if (listeners.size) void refreshDownloads().catch(() => {})
    })

  return {
    getDownloadSnapshot,
    getDownloadsBySeason,
    hasCancelableDownload,
    getUnavailableClients,
    downloadsLoaded,
    refreshDownloads,
    observeActiveDownloads,
    subscribeDownloads,
    reloadDownloads,
    controlDownload,
  }
}

/** The downloads this tab follows. */
const store = createDownloadStore()

export const {
  getDownloadSnapshot,
  getDownloadsBySeason,
  hasCancelableDownload,
  getUnavailableClients,
  downloadsLoaded,
  refreshDownloads,
  observeActiveDownloads,
  subscribeDownloads,
  reloadDownloads,
  controlDownload,
} = store
