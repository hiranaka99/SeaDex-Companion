import { useEffect, useRef, useSyncExternalStore } from 'react'
import {
  dismissBulkOperation,
  getBulkOperation,
  getBulkReviewRequest,
  isBulkOperationRunning,
  isBulkOperationShown,
  requestBulkReview,
  resetBulkReview,
  subscribeBulkOperation,
} from './bulk-operation'

/**
 * The bulk download or cancellation shown in the operation banner, for the operation indicators: it re-renders on
 * every progress tick. Views that only care whether a batch runs or shows read `useBulkOperationRunning` or
 * `useBulkOperationShown` instead.
 */
export function useBulkOperation() {
  const { operation, reviewAvailable } = useSyncExternalStore(subscribeBulkOperation, getBulkOperation)
  return {
    operation,
    running: operation?.phase === 'running',
    reviewAvailable,
    dismiss: dismissBulkOperation,
    requestReview: requestBulkReview,
    resetReview: resetBulkReview,
  }
}

/** Whether a bulk download or cancellation is running; unchanged by its progress ticks. */
export const useBulkOperationRunning = () => useSyncExternalStore(subscribeBulkOperation, isBulkOperationRunning)

/** Whether the operation banner shows a bulk operation; unchanged by its progress ticks. */
export const useBulkOperationShown = () => useSyncExternalStore(subscribeBulkOperation, isBulkOperationShown)

/**
 * Runs `onRequest` each time a banner asks to review the current batch. The request counter outlives the
 * views, so only requests made after this view mounted count.
 */
export function useBulkReviewRequest(onRequest: () => void) {
  const reviewRequest = useSyncExternalStore(subscribeBulkOperation, getBulkReviewRequest)
  const seen = useRef(reviewRequest)
  const handler = useRef(onRequest)
  handler.current = onRequest
  useEffect(() => {
    if (reviewRequest === seen.current) return
    seen.current = reviewRequest
    handler.current()
  }, [reviewRequest])
}
