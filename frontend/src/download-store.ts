import { rowKey } from '../../shared/ids.js'
import * as api from './api.js'
import { isCancelable, movingPhase, revisionBefore, type DownloadProgress } from '../../shared/download-contracts.js'
import type { ActiveDownloads } from '../../shared/contracts.js'
import { normalizeTorrentPath, planTorrents } from '../../shared/download-plan.js'
import { cutInScope } from '../../shared/episode-cuts.js'
import { liveEvents } from './live-events.js'
import { followLiveTopic, type LiveTab, type LiveTopicFollower } from './live-topic.js'
import { browserPage } from './page-environment.js'
import { statusStore, type StatusFeed } from './status-store.js'
import type { ResultItem } from './types.js'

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
    const fetched = scope && cutInScope([release], scope)
    const privateIds = new Set((release.private_sources || []).map(source => source.id))
    if (progress.protocol === 'usenet')
      return (
        release.info_hashes.some(hash => hash.toLowerCase() === progress.source_hash.toLowerCase()) ||
        privateIds.has(progress.source_hash)
      )
    if (progress.source_alias && privateIds.has(progress.source_alias)) {
      const wanted = release.selected_files || []
      return !fetched || (wanted.length > 0 && wanted.every(fetched))
    }
    const source = planTorrents([{ release, category: progress.category }]).find(
      source => source.hash === progress.source_hash.toLowerCase(),
    )
    if (!source) return false
    return !fetched || Boolean(source.selectedFiles?.length && source.selectedFiles.every(fetched))
  })
}

export type DownloadsBySeason = ReadonlyMap<string, readonly DownloadProgress[]>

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

interface PendingControl {
  expected: DownloadProgress | undefined
}
interface Controls {
  pending: PendingControl[]
  confirmed: DownloadProgress | undefined
}

export interface DownloadStore {
  getDownloadSnapshot(this: void): Record<string, DownloadProgress>
  getDownloadsBySeason(this: void): DownloadsBySeason
  hasCancelableDownload(this: void): boolean
  getUnavailableClients(this: void): api.AllDownloadProgress['unavailable_clients']
  downloadsLoaded(this: void): boolean
  refreshDownloads(this: void): Promise<void>
  subscribeDownloads(this: void, listener: () => void): () => void
  reloadDownloads(this: void): Promise<void>
  invalidateDownloadProgress(this: void): void
  controlDownload(this: void, recordId: string, action: api.DownloadAction, deleteFiles?: boolean): Promise<void>
}

export interface DownloadStoreOptions extends LiveTab {
  statuses?: StatusFeed
  read?: () => Promise<api.AllDownloadProgress>
  control?: typeof api.controlDownload
}

export function createDownloadStore({
  events = liveEvents,
  statuses = statusStore,
  page = browserPage,
  read = api.getAllDownloadProgress,
  control: sendControl = api.controlDownload,
}: DownloadStoreOptions = {}): DownloadStore {
  const listeners = new Set<() => void>()
  let snapshot: Record<string, DownloadProgress> = {}
  let bySeason: DownloadsBySeason = new Map()
  let cancelable = false
  let unavailableClients: api.AllDownloadProgress['unavailable_clients']
  let loaded = false
  let serialized = ''
  let serializedRecords = new Map<string, string>()
  let readRevision: string | undefined
  let follower: LiveTopicFollower | undefined
  let stopStatus: (() => void) | undefined
  let generation = 0
  let pending: Promise<void> | undefined
  /**
   * The downloads with a control still unanswered. A read answered meanwhile may have seen the client before the
   * control reached it, so these downloads keep showing what their newest control is expected to leave.
   */
  const controlling = new Map<string, Controls>()
  const newestControl = (controls: Controls): PendingControl | undefined =>
    controls.pending[controls.pending.length - 1]
  const emit = () => {
    for (const listener of listeners) listener()
  }

  const getDownloadSnapshot = () => snapshot
  const getDownloadsBySeason = () => bySeason
  const hasCancelableDownload = () => cancelable
  const getUnavailableClients = () => unavailableClients
  const downloadsLoaded = () => loaded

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
    const request = read()
      .then(all => {
        if (current === generation) takeProgress(all)
      })
      .finally(() => {
        if (pending === request) pending = undefined
      })
    pending = request
    return request
  }

  const POLL_MS = 3000
  const IDLE_POLL_MS = 30_000

  let reported: ActiveDownloads | undefined
  const anythingMoving = (): boolean =>
    (reported?.count ?? 0) > 0 || Object.values(snapshot).some(item => movingPhase(item.phase))

  const pollDelay = () => (anythingMoving() ? POLL_MS : IDLE_POLL_MS)

  const unread = () => reported?.revision !== readRevision

  function observeActiveDownloads(active: ActiveDownloads | undefined): void {
    if (!active) return
    const changed = reported !== undefined && reported.revision !== active.revision && active.revision !== readRevision
    const quickening = active.count > 0 && !anythingMoving() && !pending
    reported = active
    const wake = events.connected() ? changed : changed || quickening
    if (wake) follower?.readNow(unread)
  }

  function subscribeDownloads(listener: () => void): () => void {
    listeners.add(listener)
    follower ??= followLiveTopic<void, 'downloads'>(
      {
        events: ['downloads'],
        ordered: true,
        read: refreshDownloads,
        takeRead: pollDelay,
        takeEvent: ({ data }) => takeProgress(data),
        failed: pollDelay,
      },
      events,
      page,
    )
    stopStatus ??= statuses.subscribeStatus({ take: status => observeActiveDownloads(status.active_downloads) })
    return () => {
      if (!listeners.delete(listener) || listeners.size) return
      follower?.stop()
      follower = undefined
      stopStatus?.()
      stopStatus = undefined
    }
  }

  async function reloadDownloads(): Promise<void> {
    discardReads()
    await refreshDownloads().catch(() => {})
  }

  function invalidateDownloadProgress(): void {
    discardReads()
    if (listeners.size) void refreshDownloads().catch(() => {})
  }

  /** Progress reads begun before now answer for a client state a command may have changed, so their answers are dropped. */
  function discardReads(): void {
    generation += 1
    pending = undefined
  }

  function patchDownload(recordId: string, view: DownloadProgress | undefined, answered: boolean): void {
    const records = { ...snapshot }
    if (view) records[recordId] = view
    else delete records[recordId]
    snapshot = records
    bySeason = indexDownloadsBySeason(records)
    cancelable = Object.values(records).some(isCancelable)
    serialized = ''
    if (view && answered) serializedRecords.set(recordId, JSON.stringify(view))
    else serializedRecords.delete(recordId)
    emit()
  }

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
      result = await sendControl(recordId, action, deleteFiles)
    } catch (error) {
      settleControl(recordId, control, undefined)
      throw error
    }
    settleControl(recordId, control, { download: result.download ?? undefined })
  }

  function settleControl(
    recordId: string,
    control: PendingControl | undefined,
    answer: { download: DownloadProgress | undefined } | undefined,
  ): void {
    discardReads()
    const controls = control && controlling.get(recordId)
    if (!control || !controls) {
      if (answer) patchDownload(recordId, answer.download, true)
      return
    }
    const newest = newestControl(controls) === control
    controls.pending.splice(controls.pending.indexOf(control), 1)
    if (answer) controls.confirmed = answer.download
    const next = newestControl(controls)
    if (next) {
      if (newest) patchDownload(recordId, next.expected, false)
      return
    }
    controlling.delete(recordId)
    patchDownload(recordId, controls.confirmed, answer !== undefined)
  }

  return {
    getDownloadSnapshot,
    getDownloadsBySeason,
    hasCancelableDownload,
    getUnavailableClients,
    downloadsLoaded,
    refreshDownloads,
    subscribeDownloads,
    reloadDownloads,
    invalidateDownloadProgress,
    controlDownload,
  }
}

export const downloadStore = createDownloadStore()

export const {
  getDownloadSnapshot,
  getDownloadsBySeason,
  hasCancelableDownload,
  getUnavailableClients,
  downloadsLoaded,
  refreshDownloads,
  subscribeDownloads,
  reloadDownloads,
  invalidateDownloadProgress,
  controlDownload,
} = downloadStore
