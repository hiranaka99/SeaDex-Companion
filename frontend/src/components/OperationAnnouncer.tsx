import { memo, useSyncExternalStore } from 'react'
import { bulkOperation, type BulkOperationState } from '../bulk-operation'
import type { Status } from '../types'
import { bulkNotice, isScanNoticeVisible, scanNotice } from './OperationParts'

const useBulk = <T extends string | boolean>(read: (bulk: BulkOperationState) => T) =>
  useSyncExternalStore(bulkOperation.subscribe, () => {
    const { operation } = bulkOperation.getSnapshot()
    return operation && read(operation)
  })

interface Props {
  status: Status
  scanCompleted: string | null
  scanCancelledDismissed: boolean
}

/** The cards that show a scan or a batch change with every title, so only the state is announced, from here. */
function OperationAnnouncer({ status, scanCompleted, scanCancelledDismissed }: Props) {
  const bulk = useBulk(operation => {
    const notice = bulkNotice(operation)
    return notice.running ? notice.title : `${notice.title} · ${notice.detail}`
  })
  const bulkFailed = useBulk(operation => operation.phase === 'error')
  const scan =
    isScanNoticeVisible(status, scanCompleted, scanCancelledDismissed) &&
    (status.running ? 'Scan running' : scanNotice(status, scanCompleted).title)
  const scanFailed = scan === 'Scan failed'
  return (
    <div className="sr-only">
      <p role="status">{!scanFailed && scan}</p>
      <p role="status">{!bulkFailed && bulk}</p>
      {scanFailed && <p role="alert">{scan}</p>}
      {bulkFailed && <p role="alert">{bulk}</p>}
    </div>
  )
}

export default memo(OperationAnnouncer)
