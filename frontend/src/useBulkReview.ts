import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { createBulkReview, type BulkReviewPorts } from './bulk-review'
import type { BrowserSendRoutes } from './send-routes'
import { observeUsenetAvailability } from './usenet-observation'
import type { BulkSession, BulkSessionView } from './bulk-session'

const browserPorts = (session: BulkSession): BulkReviewPorts => ({
  save: session.save,
  preflight: (selections, refresh, signal) => api.preflightDownload(selections, 'bulk', refresh, signal),
  usenet: {
    revision: api.getUsenetAvailabilityRevision,
    subscribe: api.subscribeUsenetAvailability,
    observe: observeUsenetAvailability,
    cancelChecks: api.cancelUsenetChecks,
  },
  submission: session.submission,
  delay: (run, ms) => {
    const timer = window.setTimeout(run, ms)
    return () => window.clearTimeout(timer)
  },
})

export function useBulkReview(
  open: boolean,
  sendRoutes: BrowserSendRoutes,
  preferTarget: boolean,
  session: BulkSession,
  { picks, listed, results, library }: BulkSessionView,
) {
  const [review] = useState(() =>
    createBulkReview(browserPorts(session), { results, library, picks, listed, sendRoutes, preferTarget }),
  )
  useLayoutEffect(() => {
    review.dispatch({ type: 'sync', open, results, library, picks, listed, sendRoutes, preferTarget })
  }, [review, open, results, library, picks, listed, sendRoutes, preferTarget])
  useEffect(() => () => review.dispose(), [review])
  const view = useSyncExternalStore(review.subscribe, review.getSnapshot)
  return { view, dispatch: review.dispatch, renew: review.renew }
}
