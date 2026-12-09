import { useEffect, useRef, useSyncExternalStore } from 'react'
import { bulkOperation } from './bulk-operation'

const { subscribe, getSnapshot, isRunning, reviewRequest, dismiss, requestReview, resetReview } = bulkOperation

/**
 * The bulk download or cancellation shown in the operation banner, for the operation indicators: it re-renders on
 * every progress tick. Views that only care whether a batch runs read `useBulkOperationRunning` instead.
 */
export function useBulkOperation() {
  const { operation, reviewAvailable } = useSyncExternalStore(subscribe, getSnapshot)
  return {
    operation,
    running: operation?.phase === 'running',
    reviewAvailable,
    dismiss,
    requestReview,
    resetReview,
  }
}

/** Whether a bulk download or cancellation is running; unchanged by its progress ticks. */
export const useBulkOperationRunning = () => useSyncExternalStore(subscribe, isRunning)

/**
 * Runs `onRequest` each time a banner asks to review the current batch. The request counter outlives the
 * views, so only requests made after this view mounted count.
 */
export function useBulkReviewRequest(onRequest: () => void) {
  const request = useSyncExternalStore(subscribe, reviewRequest)
  const seen = useRef(request)
  const handler = useRef(onRequest)
  handler.current = onRequest
  useEffect(() => {
    if (request === seen.current) return
    seen.current = request
    handler.current()
  }, [request])
}
