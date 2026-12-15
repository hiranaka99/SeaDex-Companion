import { useEffect, useRef, useSyncExternalStore } from 'react'
import { bulkOperation } from './bulk-operation'

const { subscribe, getSnapshot, isRunning, reviewRequest, dismiss, requestReview, resetReview } = bulkOperation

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

export const useBulkOperationRunning = () => useSyncExternalStore(subscribe, isRunning)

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
