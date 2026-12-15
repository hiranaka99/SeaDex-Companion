import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { bulkJobStore } from './bulk-job-store'
import { bulkOperation } from './bulk-operation'
import { createBulkSession, type BulkSessionPorts } from './bulk-session'
import { useToast } from './components/Toast'
import { downloadStore } from './download-store'

const browserPorts = (notify: BulkSessionPorts['notify']): BulkSessionPorts => ({
  api: { startDownloadJob: api.startDownloadJob, cancelDownloads: api.cancelDownloads },
  jobs: bulkJobStore,
  operation: bulkOperation,
  downloads: downloadStore,
  notify,
})

export function useBulkSession(active: boolean) {
  const toast = useToast()
  const latest = useRef(toast)
  latest.current = toast
  const [session] = useState(() =>
    createBulkSession(browserPorts((message, tone) => latest.current.show(message, tone))),
  )
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot)
  useEffect(() => {
    if (!active) session.close()
  }, [active, session])
  return { session, view }
}
