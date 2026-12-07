import type { CancelableDownload } from '../../shared/download-contracts.js'
import { cancelableDownloads, type AssociationTitleSource } from '../../shared/cancelable-downloads.js'
import { downloadsLoaded, getDownloadSnapshot } from './download-store.js'

/** What the Bulk cancel dialog lists and which of those rows are checked. */
export interface CancelList {
  items: CancelableDownload[]
  /** Checked state by record ID; a row missing here is checked. */
  enabled: Record<string, boolean>
  /** Whether the list is known yet, even when empty; until then the dialog shows it is loading. */
  known: boolean
}

/**
 * The list the dialog opens with: the live download store's cancelable downloads, every one checked. It is known once
 * the store has loaded, so a loaded store with nothing to cancel opens on the empty list rather than a spinner.
 */
export function seedCancelList(results: readonly AssociationTitleSource[]): CancelList {
  const items = cancelableDownloads(Object.values(getDownloadSnapshot()), results)
  return { items, enabled: Object.fromEntries(items.map(item => [item.record_id, true])), known: downloadsLoaded() }
}

/**
 * The list once the server answered: its rows replace the shown ones, a row still listed keeps the check the user
 * gave it, and a row new to the list arrives checked.
 */
export function refreshedCancelList(current: CancelList, items: CancelableDownload[]): CancelList {
  return {
    items,
    enabled: Object.fromEntries(items.map(item => [item.record_id, current.enabled[item.record_id] !== false])),
    known: true,
  }
}
