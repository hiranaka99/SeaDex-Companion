import { memo } from 'react'
import { type Status } from '../types'
import { buttonBase, cx } from '../styles'
import Icon from './Icons'
import ProgressFill from './ProgressFill'
import { bulkNotice, isScanNoticeVisible, NoticeIcon, OperationErrors, scanNotice, SweepRow } from './OperationParts'
import { useBulkOperation } from '../useBulkOperation'

interface Props {
  status: Status
  scanCompleted: string | null
  scanCancelledDismissed: boolean
  onRetryScan: () => void
  onCancelScan: () => void
  onOpenLibrary: () => void
  onOpenConfig: () => void
  onDismissScan: () => void
}

function OperationCenter({
  status,
  scanCompleted,
  scanCancelledDismissed,
  onRetryScan,
  onCancelScan,
  onOpenLibrary,
  onOpenConfig,
  onDismissScan,
}: Props) {
  const bulkOperation = useBulkOperation()
  const bulk = bulkOperation.operation
  const onDismissBulk = bulkOperation.dismiss
  const onReviewBulk = bulkOperation.reviewAvailable ? bulkOperation.requestReview : undefined
  const scanVisible = isScanNoticeVisible(status, scanCompleted, scanCancelledDismissed)
  const usenet = status.usenet_prefetch
  if (!scanVisible && !bulk && !usenet?.running) return null
  const scan = scanNotice(status, scanCompleted)
  const batch = bulk && bulkNotice(bulk)

  return (
    <section
      className="operation-center sticky top-0 z-40 mb-5 divide-y divide-line rounded-card border border-line bg-canvas-soft px-4"
      aria-label="Application operations"
    >
      {scanVisible && (
        <div className="py-3">
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5">
            <NoticeIcon notice={scan} />
            <div className="min-w-0">
              <div className="text-sm font-extrabold text-ink wrap-anywhere">{scan.title}</div>
              <div className="mt-1 whitespace-pre-wrap text-xs text-muted wrap-anywhere">{scan.detail}</div>
            </div>
            {!status.running && !status.webhook_scan.queued && (status.cancelled || scanCompleted) && (
              <button
                type="button"
                className="touch-target grid size-8 cursor-pointer place-items-center rounded-lg text-muted hover:bg-panel hover:text-ink"
                onClick={onDismissScan}
                aria-label={status.cancelled ? 'Dismiss scan cancellation' : 'Dismiss scan completion'}
              >
                <Icon name="close" size={16} />
              </button>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {status.running && (
              <button
                type="button"
                className={cx(buttonBase, 'border-bad/35 bg-bad/10 text-bad hover:bg-bad/18')}
                onClick={onCancelScan}
              >
                Cancel scan
              </button>
            )}
            {!status.running && status.error && (
              <button
                type="button"
                className={cx(buttonBase, 'border-bad/35 bg-bad/10 text-bad hover:bg-bad/18')}
                onClick={onRetryScan}
              >
                <Icon name="refresh" size={15} />
                Retry scan
              </button>
            )}
            {!status.running && status.error && (
              <button
                type="button"
                className={cx(buttonBase, 'border-line bg-panel text-ink hover:text-ink')}
                onClick={onOpenConfig}
              >
                <Icon name="settings" size={15} />
                Configuration
              </button>
            )}
            {!status.running && Object.keys(status.source_errors).length > 0 && (
              <button
                type="button"
                className={cx(buttonBase, 'border-warn/35 bg-warn/10 text-warn')}
                onClick={onOpenConfig}
              >
                Integration warning
              </button>
            )}
            <button
              type="button"
              className={cx(buttonBase, 'border-line bg-panel text-ink hover:text-ink')}
              onClick={onOpenLibrary}
            >
              Open library
            </button>
          </div>
          {!status.running && status.error && <OperationErrors label="Scan error details" message={status.error} />}
          {status.running && (
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-panel-raised">
              <ProgressFill percent={scan.percent} sliver={Boolean(status.total)} className="bg-accent" />
            </div>
          )}
        </div>
      )}

      {usenet?.running && <SweepRow usenet={usenet} className="py-3" />}

      {bulk && batch && (
        <div className="py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <NoticeIcon notice={batch} />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-extrabold wrap-anywhere">{batch.title}</div>
              <div className="mt-1 whitespace-pre-wrap text-xs text-muted wrap-anywhere">{batch.detail}</div>
            </div>
            {bulk.total > 0 && (
              <span className="rounded-full border border-line bg-panel px-2.5 py-1 text-xs font-bold tabular-nums text-muted">
                {bulk.settled}/{bulk.total}
              </span>
            )}
            <button
              type="button"
              className={cx(buttonBase, 'border-line bg-panel text-ink hover:text-ink')}
              onClick={onReviewBulk || onOpenLibrary}
            >
              {onReviewBulk ? 'Review batch' : 'Open library'}
            </button>
            {bulk.phase !== 'running' && (
              <button
                type="button"
                className="touch-target grid size-8 cursor-pointer place-items-center rounded-lg text-muted hover:bg-panel hover:text-ink"
                onClick={onDismissBulk}
                aria-label="Dismiss download status"
              >
                <Icon name="close" size={16} />
              </button>
            )}
          </div>
          {(bulk.phase === 'error' || Boolean(bulk.failures?.length)) && (
            <OperationErrors label="Download error details" message={bulk.message} failures={bulk.failures} />
          )}
          {bulk.phase === 'running' && bulk.total > 0 && (
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-panel-raised">
              <ProgressFill percent={batch.percent} className="bg-linear-to-r from-accent to-good" />
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export default memo(OperationCenter)
