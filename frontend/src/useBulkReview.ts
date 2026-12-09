import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { createBulkReview, type BulkReviewPorts, type SubmissionPort } from './bulk-review'
import { browserSendRoutes } from './send-routes'
import type { Config, ResultItem } from './types'
import { observeUsenetAvailability } from './usenet-observation'
import { preferencesAreDefault } from '../../shared/settings'

/** The browser's adapter of the bulk review's ports: the api, Usenet observation and the window's timers. */
const browserPorts = (submission: SubmissionPort): BulkReviewPorts => ({
  preflight: (selections, refresh, signal) => api.preflightDownload(selections, 'bulk', refresh, signal),
  usenet: {
    revision: api.getUsenetAvailabilityRevision,
    subscribe: api.subscribeUsenetAvailability,
    observe: observeUsenetAvailability,
    cancelChecks: api.cancelUsenetChecks,
  },
  submission,
  delay: (run, ms) => {
    const timer = window.setTimeout(run, ms)
    return () => window.clearTimeout(timer)
  },
})

/**
 * The bulk review (`bulk-review.ts`), bound to React: its snapshot and its `dispatch`. It reviews `results` with the
 * send routes and target preference `config` gives, and reads the batch the session started from `submission`.
 */
export function useBulkReview(open: boolean, results: ResultItem[], config: Config | null, submission: SubmissionPort) {
  /** What each release can be sent through; stable so the review is not rebuilt each render. */
  const sendRoutes = useMemo(() => browserSendRoutes(config), [config])
  const preferTarget = Boolean(config?.release_preferences && !preferencesAreDefault(config.release_preferences))
  const [review] = useState(() => createBulkReview(browserPorts(submission), { results, sendRoutes, preferTarget }))
  // Before paint, so a render never shows the review for inputs the store has not seen.
  useLayoutEffect(() => {
    review.dispatch({ type: 'sync', open, results, sendRoutes, preferTarget })
  }, [review, open, results, sendRoutes, preferTarget])
  useEffect(() => () => review.dispose(), [review])
  const view = useSyncExternalStore(review.subscribe, review.getSnapshot)
  return { view, dispatch: review.dispatch }
}
