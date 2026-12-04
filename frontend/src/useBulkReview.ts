import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { createBulkReview, type BulkReviewPorts, type ReviewInputs } from './bulk-review'
import { observeUsenetAvailability } from './usenet-observation'

/** The browser's adapter of the bulk review's ports: the api, Usenet observation and the window's timers. */
const browserPorts: BulkReviewPorts = {
  preflight: (selections, refresh, signal) => api.preflightDownload(selections, 'bulk', refresh, signal),
  usenet: {
    revision: api.getUsenetAvailabilityRevision,
    subscribe: api.subscribeUsenetAvailability,
    observe: observeUsenetAvailability,
    cancelChecks: api.cancelUsenetChecks,
  },
  delay: (run, ms) => {
    const timer = window.setTimeout(run, ms)
    return () => window.clearTimeout(timer)
  },
}

/** The bulk review (`bulk-review.ts`), bound to React: its snapshot and its `dispatch`. */
export function useBulkReview(open: boolean, inputs: ReviewInputs) {
  const [review] = useState(() => createBulkReview(browserPorts, inputs))
  const { results, sendRoutes, preferTarget, job, busy } = inputs
  // Before paint, so a render never shows the review for inputs the store has not seen.
  useLayoutEffect(() => {
    review.dispatch({ type: 'sync', open, results, sendRoutes, preferTarget, job, busy })
  }, [review, open, results, sendRoutes, preferTarget, job, busy])
  useEffect(() => () => review.dispose(), [review])
  const view = useSyncExternalStore(review.subscribe, review.getSnapshot)
  return { view, dispatch: review.dispatch }
}
