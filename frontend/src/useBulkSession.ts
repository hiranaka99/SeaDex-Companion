import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { bulkJobStore } from './bulk-job-store'
import { bulkOperation } from './bulk-operation'
import { createBulkSession, type BulkSessionPorts } from './bulk-session'
import { useToast } from './components/Toast'
import { browserPlanStorage } from './upgrade-plan'
import { downloadStore } from './download-store'

const browserPorts = (username: string, notify: BulkSessionPorts['notify']): BulkSessionPorts => ({
  plans: browserPlanStorage(username),
  api: {
    startDownloadJob: api.startDownloadJob,
    reviewExpired: api.reviewExpired,
    cancelDownloads: api.cancelDownloads,
  },
  jobs: bulkJobStore,
  operation: bulkOperation,
  downloads: downloadStore,
  notify,
})

export function useBulkSession(active: boolean, username: string) {
  const toast = useToast()
  const latest = useRef(toast)
  latest.current = toast
  const [session] = useState(() =>
    createBulkSession(browserPorts(username, (message, tone) => latest.current.show(message, tone))),
  )
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot)
  useEffect(() => {
    if (!active && session.getSnapshot().reviewing === 'cancel') session.close()
  }, [active, session])
  return { session, view }
}
