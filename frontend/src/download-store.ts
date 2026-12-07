import { rowKey } from '../../shared/ids.js'
import * as api from './api.js'
import { isCancelable, type DownloadProgress } from '../../shared/download-contracts.js'
import { normalizeTorrentPath, planTorrents } from '../../shared/download-plan.js'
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

const listeners = new Set<() => void>()
let snapshot: Record<string, DownloadProgress> = {}
let bySeason: DownloadsBySeason = new Map()
let cancelable = false
let unavailableClients: api.AllDownloadProgress['unavailable_clients']
/** The answer the snapshot was built from, to tell a changed answer from a repeated one. */
let serialized = ''
/** Each record as last answered, so a record that did not change keeps its object. */
let serializedRecords = new Map<string, string>()
let timer: number | undefined
let polling = false
let generation = 0
let pending: Promise<void> | undefined
const emit = () => {
  for (const listener of listeners) listener()
}

/** Progress rows keyed by download record_id. */
export const getDownloadSnapshot = () => snapshot
/** The snapshot's rows by season key, built once per snapshot; the same object until the snapshot changes. */
export const getDownloadsBySeason = () => bySeason
/** Whether any download could be cancelled: a primitive, so a progress-only update changes nothing for its readers. */
export const hasCancelableDownload = () => cancelable
/**
 * The download clients the last answer could not reach. A change to them alone still notifies subscribers, but no
 * card's downloads change with it, so no card re-renders: a reader that shows them must read them here.
 */
export const getUnavailableClients = () => unavailableClients

/** A background tab reads nothing; it catches up as soon as it is shown again. */
// `document?.hidden` would throw where `document` is not declared at all, as in the Node tests.
// oxlint-disable-next-line typescript/prefer-optional-chain
const pageHidden = () => typeof document !== 'undefined' && document.hidden

export function refreshDownloads(): Promise<void> {
  if (pending) return pending
  const current = generation
  const request = api
    .getAllDownloadProgress()
    .then(all => {
      if (current !== generation) return
      // Every card reads this snapshot, so an unchanged answer keeps the same object and renders nothing.
      const next = JSON.stringify([all.downloads, all.unavailable_clients])
      if (next === serialized) return
      serialized = next
      // A record whose answer did not change keeps its object, so only the cards it belongs to see a change.
      const records: Record<string, DownloadProgress> = {}
      const answered = new Map<string, string>()
      for (const [id, item] of Object.entries(all.downloads)) {
        const text = JSON.stringify(item)
        answered.set(id, text)
        records[id] = serializedRecords.get(id) === text && snapshot[id] ? snapshot[id] : item
      }
      serializedRecords = answered
      snapshot = records
      bySeason = indexDownloadsBySeason(records)
      cancelable = Object.values(records).some(isCancelable)
      unavailableClients = all.unavailable_clients
      emit()
    })
    .finally(() => {
      if (pending === request) pending = undefined
    })
  pending = request
  return request
}

const POLL_MS = 3000

function schedule(): void {
  timer = undefined
  // The first read goes ahead even in the background, so a tab opened there is ready when it is shown.
  if (pageHidden() && serialized) {
    timer = window.setTimeout(schedule, POLL_MS)
    return
  }
  void refreshDownloads()
    .catch(() => {})
    .finally(() => {
      if (listeners.size) timer = window.setTimeout(schedule, POLL_MS)
      else polling = false
    })
}

export function subscribeDownloads(listener: () => void): () => void {
  listeners.add(listener)
  if (!polling) {
    polling = true
    schedule()
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size && timer !== undefined) {
      window.clearTimeout(timer)
      timer = undefined
      polling = false
    }
  }
}

/** Force a fresh read of the server snapshot after a command completes. */
export async function reloadDownloads(): Promise<void> {
  generation += 1
  pending = undefined
  api.invalidateDownloadProgress()
  await refreshDownloads().catch(() => {})
}

export async function controlDownload(
  recordId: string,
  action: api.DownloadAction,
  deleteFiles = false,
): Promise<void> {
  const result = await api.controlDownload(recordId, action, deleteFiles)
  if (!result.ok) throw new Error(result.error || `Could not ${action} the download`)
  await reloadDownloads()
}

if (typeof window !== 'undefined')
  window.addEventListener(api.DOWNLOAD_PROGRESS_INVALIDATED_EVENT, () => {
    generation += 1
    pending = undefined
    if (listeners.size) void refreshDownloads().catch(() => {})
  })
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && listeners.size) void refreshDownloads().catch(() => {})
  })
