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

export function setState(values: Partial<ScanState>): void {
  Object.assign(scanState, values)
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
export function cancelScan(): boolean {
  if (!activeScanController || activeScanController.signal.aborted) return false
  activeScanController.abort()
  return true
}
