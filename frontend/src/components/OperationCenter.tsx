import { memo } from 'react'
import { type Status } from '../types'
import { buttonBase, cx } from '../styles'
import { displayDateTime } from '../datetime'
import { usenetPauseText } from '../utils'
import { sweepProgress } from '../usenet-review'
import Icon, { type IconName } from './Icons'
import ProgressFill from './ProgressFill'
import type { BulkOperationState } from '../bulk-operation'
import { useBulkOperation } from '../useBulkOperation'

interface Props {
  status: Status
  scanCompleted: string | null
  scanCancelledDismissed?: boolean
  onRetryScan: () => void
  onCancelScan: () => void
  onOpenLibrary: () => void
  onOpenConfig: () => void
  onDismissScan: () => void
}

export function isScanNoticeVisible(
  status: Status,
  scanCompleted: string | null,
  scanCancelledDismissed = false,
): boolean {
  return (
    status.running ||
    Boolean(status.error) ||
    (status.cancelled && !scanCancelledDismissed) ||
    Boolean(scanCompleted) ||
    status.webhook_scan.queued
  )
}

export function queuedScanNotice({
  queued,
  sources,
}: Status['webhook_scan']): { title: string; detail: string } | null {
  if (!queued) return null
  return sources.length
    ? { title: 'Scan queued', detail: `Starts after new ${sources.join(' + ')} entries settle` }
    : {
        title: 'Import check queued',
        detail: 'Starts shortly to check whether a finished download was imported',
      }
}

export function scanNotice(status: Status): { title: string; icon: IconName; failed: boolean; done: boolean } {
  const queued = queuedScanNotice(status.webhook_scan)
  if (status.running)
    return { title: status.message || 'Scanning library…', icon: 'refresh', failed: false, done: false }
  if (queued) return { title: queued.title, icon: 'clock', failed: false, done: false }
  if (status.cancelled) return { title: 'Scan cancelled', icon: 'alert', failed: true, done: false }
  if (status.error) return { title: 'Scan failed', icon: 'alert', failed: true, done: false }
  return { title: 'Scan complete', icon: 'check', failed: false, done: true }
}

export function bulkOperationTitle(bulk: BulkOperationState): string {
  const action = bulk.action === 'start' ? 'Downloads' : 'Download cancellation'
  const phase =
    bulk.phase === 'running'
      ? 'In progress'
      : bulk.phase === 'success'
        ? 'Complete'
        : bulk.phase === 'warning'
          ? 'Completed with issues'
          : 'Failed'
  return `${action} · ${phase}`
}

export function bulkOperationSummary(bulk: BulkOperationState): string {
  return bulk.phase === 'error' ? 'Review the error details before retrying.' : bulk.message
}

function OperationCenter({
  status,
  scanCompleted,
  scanCancelledDismissed = false,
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
  const queuedScan = queuedScanNotice(status.webhook_scan)
  const usenet = status.usenet_prefetch
  if (!scanVisible && !bulk && !usenet?.running) return null
  const progress = status.total ? Math.min(100, Math.round((status.progress / status.total) * 100)) : 0
  const bulkProgress = bulk?.total ? Math.min(100, Math.round((bulk.settled / bulk.total) * 100)) : 0
  const sweep = usenet?.running ? sweepProgress(usenet) : null
  const scan = scanNotice(status)

  return (
    <section
      className="operation-center sticky top-0 z-40 mb-5 divide-y divide-line rounded-card border border-line bg-canvas-soft px-4"
      aria-label="Application operations"
    >
      {scanVisible && (
        <div className="py-3">
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5">
            <span
              className={cx(
                'grid size-8 shrink-0 place-items-center rounded-lg',
                scan.failed
                  ? 'bg-bad/12 text-bad'
                  : scan.done
                    ? 'bg-good/12 text-good'
                    : 'bg-accent/12 text-accent-bright',
              )}
            >
              {status.running ? (
                <span className="size-4 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
              ) : (
                <Icon name={scan.icon} size={17} />
              )}
            </span>
            <div className="min-w-0" role={(status.error || status.cancelled) && !status.running ? 'alert' : 'status'}>
              <div className="text-sm font-extrabold text-ink wrap-anywhere">{scan.title}</div>
              <div className="mt-1 whitespace-pre-wrap text-xs text-muted wrap-anywhere">
                {status.running
                  ? status.total
                    ? `${status.progress}/${status.total} titles · ${progress}%`
                    : 'Preparing scan…'
                  : queuedScan
                    ? queuedScan.detail
                    : status.cancelled
                      ? 'Previous complete results were preserved'
                      : status.error
                        ? 'Review the error details or check your integrations.'
                        : `Completed ${displayDateTime(scanCompleted)}`}
              </div>
            </div>
            {!status.running && !queuedScan && (status.cancelled || scanCompleted) && (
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
          {!status.running && status.error && (
            <details className="mt-3 border-t border-bad/25 pt-2 text-xs">
              <summary className="touch-target w-fit cursor-pointer rounded-md py-1 font-semibold text-ink">
                Error details
              </summary>
              <div
                className="operation-diagnostics app-scrollbar mt-2 overflow-y-auto whitespace-pre-wrap text-muted wrap-anywhere"
                tabIndex={0}
                role="region"
                aria-label="Scan error details"
              >
                {status.error}
              </div>
            </details>
          )}
          {status.running && (
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-panel-raised">
              <ProgressFill percent={progress} sliver={Boolean(status.total)} className="bg-accent" />
            </div>
          )}
        </div>
      )}

      {usenet?.running && sweep && (
        <div className="py-3" role="status">
          <div className="flex items-center gap-2">
            <span
              className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-sky/30 border-t-sky"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 text-xs font-semibold text-muted">{sweep.label}</span>
            <span className="shrink-0 text-xs font-bold tabular-nums text-muted-dim">
              {sweep.checked}/{sweep.total}
            </span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-panel-raised">
            <ProgressFill
              percent={sweep.total ? Math.round((sweep.checked / sweep.total) * 100) : 0}
              className="bg-sky"
            />
          </div>
          {usenetPauseText(usenet.paused) && (
            <div className="mt-1 text-xs text-muted-dim">{usenetPauseText(usenet.paused)}</div>
          )}
        </div>
      )}

      {bulk && (
        <div className="py-3" role={bulk.phase === 'error' ? 'alert' : 'status'} aria-live="polite">
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className={cx(
                'grid size-8 shrink-0 place-items-center rounded-lg',
                bulk.phase === 'error'
                  ? 'bg-bad/12 text-bad'
                  : bulk.phase === 'warning'
                    ? 'bg-warn/12 text-warn'
                    : bulk.phase === 'success'
                      ? 'bg-good/12 text-good'
                      : 'bg-accent/12 text-accent-bright',
              )}
            >
              {bulk.phase === 'running' ? (
                <span className="size-4 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
              ) : (
                <Icon name={bulk.phase === 'success' ? 'check' : 'alert'} size={17} />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-extrabold wrap-anywhere">{bulkOperationTitle(bulk)}</div>
              <div className="mt-1 whitespace-pre-wrap text-xs text-muted wrap-anywhere">
                {bulkOperationSummary(bulk)}
              </div>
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
            <details className="mt-3 border-t border-bad/25 pt-2 text-xs">
              <summary className="touch-target w-fit cursor-pointer rounded-md py-1 font-semibold text-ink">
                Error details
              </summary>
              <div
                className="operation-diagnostics app-scrollbar mt-2 overflow-y-auto whitespace-pre-wrap text-muted wrap-anywhere"
                tabIndex={0}
                role="region"
                aria-label="Download error details"
              >
                {bulk.failures?.length ? (
                  <ul className="m-0 space-y-2 pl-4">
                    {bulk.failures.map((failure, index) => (
                      <li key={index}>
                        <strong className="text-ink">{failure.label}</strong>: {failure.error}
                      </li>
                    ))}
                  </ul>
                ) : (
                  bulk.message
                )}
              </div>
            </details>
          )}
          {bulk.phase === 'running' && bulk.total > 0 && (
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-panel-raised">
              <ProgressFill percent={bulkProgress} className="bg-linear-to-r from-accent to-good" />
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export default memo(OperationCenter)
