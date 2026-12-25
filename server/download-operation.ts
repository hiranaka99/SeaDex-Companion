import { downloadJobs } from './download-jobs.js'
import { HttpError } from './http-error.js'
import { refuseDuringInstall } from './lifecycle.js'

// Submissions and cancellations change the same clients and ledger, so only one runs at a time.
let claimed = false

export const downloadOperationRunning = (): boolean => claimed || downloadJobs.active()

export function requireNoOperation(message: string): void {
  refuseDuringInstall()
  if (downloadOperationRunning()) throw new HttpError(409, message, { ok: false })
}

export function claimOperation(message: string): () => void {
  requireNoOperation(message)
  claimed = true
  return () => {
    claimed = false
  }
}
