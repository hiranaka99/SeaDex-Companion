import { liveChanged } from './live-changes.js'
import type { ScanState } from './types.js'

export const scanState: ScanState = {
  running: false,
  progress: 0,
  total: 0,
  message: 'Idle',
  error: null,
  cancelled: false,
  trigger: null,
  source_errors: {},
}

export const autocheckState: { next: number | null; signature: string; pending: boolean } = {
  next: null,
  signature: '',
  pending: false,
}

/** Changes the scan state, and tells the event stream the status changed. */
export function setState(values: Partial<ScanState>): void {
  Object.assign(scanState, values)
  liveChanged('status')
}

export function getState(): ScanState {
  return { ...scanState }
}

let activeScanController: AbortController | null = null
export function beginScan(controller: AbortController): boolean {
  if (activeScanController) return false
  activeScanController = controller
  return true
}
export function endScan(controller: AbortController): void {
  if (activeScanController === controller) activeScanController = null
}
/** The controller of the last scan while its status tags and notifications still run after it unlocked. */
let postScanController: AbortController | null = null
/** Keeps `controller` cancellable until `work`, the scan's status tags and notifications, is done. */
export function trackPostScan(controller: AbortController, work: Promise<unknown>): void {
  postScanController = controller
  void work.finally(() => {
    if (postScanController === controller) postScanController = null
  })
}
/**
 * Cancels the running scan, or, when none runs, the last scan's status tags and notifications that go on after it
 * unlocked. False when there is nothing left to cancel.
 */
export function cancelScan(): boolean {
  const controller = activeScanController ?? postScanController
  if (!controller || controller.signal.aborted) return false
  controller.abort()
  return true
}
