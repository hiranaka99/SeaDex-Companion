import type { CancelableDownload } from '../../shared/download-contracts.js'
import { cancelableDownloads, type AssociatedTitle } from '../../shared/cancelable-downloads.js'
import { downloadStore, type DownloadStore } from './download-store.js'

export interface CancelList {
  items: CancelableDownload[]
  enabled: Record<string, boolean>
  known: boolean
}

export function seedCancelList(
  results: readonly AssociatedTitle[],
  downloads: Pick<DownloadStore, 'getDownloadSnapshot' | 'downloadsLoaded'> = downloadStore,
): CancelList {
  const items = cancelableDownloads(Object.values(downloads.getDownloadSnapshot()), results)
  return {
    items,
    enabled: Object.fromEntries(items.map(item => [item.record_id, true])),
    known: downloads.downloadsLoaded(),
  }
}

export function refreshedCancelList(current: CancelList, items: CancelableDownload[]): CancelList {
  return {
    items,
    enabled: Object.fromEntries(items.map(item => [item.record_id, current.enabled[item.record_id] !== false])),
    known: true,
  }
}

export function remainingCancelList(current: CancelList, items: CancelableDownload[]): CancelList {
  const listed = new Set(current.items.map(item => item.record_id))
  return refreshedCancelList(
    current,
    items.filter(item => listed.has(item.record_id)),
  )
}
