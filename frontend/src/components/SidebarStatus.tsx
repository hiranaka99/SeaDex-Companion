import { type Status } from '../types'
import { buttonBase, cx } from '../styles'
import Icon from './Icons'
import ProgressFill from './ProgressFill'
import {
  bulkNotice,
  isScanNoticeVisible,
  NOTICE_TEXT,
  NoticeIcon,
  OperationErrors,
  scanNotice,
  SweepRow,
  type OperationNotice,
} from './OperationParts'
import { useBulkOperation } from '../useBulkOperation'
import { sweepProgress } from '../usenet-review'

interface Props {
  status: Status
  scanCompleted: string | null
  scanCancelledDismissed: boolean
  collapsed: boolean
  onCancelScan: () => void
  onRetryScan: () => void
  onOpenConfig: () => void
  onDismissScan: () => void
  onExpand: () => void
}

function RailNotice({
  notice,
  title = notice.title,
  problem,
  onExpand,
}: {
  notice: OperationNotice
  title?: string
  problem: boolean
  onExpand: () => void
}) {
  return (
    <button
      type="button"
      onClick={onExpand}
      title={title}
      aria-label={problem ? `${notice.title} — expand sidebar for details` : notice.title}
      className="relative grid size-11 cursor-pointer place-items-center rounded-xl bg-panel text-accent-bright transition-colors hover:bg-panel-raised"
    >
      {notice.running ? (
        <span className="size-4 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
      ) : (
        <Icon name={notice.icon} size={18} className={NOTICE_TEXT[notice.tone]} />
      )}
      {problem && (
        <span
          className={cx('absolute right-1 top-1 size-2 rounded-full', notice.tone === 'warn' ? 'bg-warn' : 'bg-bad')}
        />
      )}
    </button>
  )
}

export default function SidebarStatus({
  status,
  scanCompleted,
  scanCancelledDismissed,
  collapsed,
  onCancelScan,
  onRetryScan,
  onOpenConfig,
  onDismissScan,
  onExpand,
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

  if (collapsed) {
    const sweep = usenet?.running ? sweepProgress(usenet) : null
    return (
      <div className="mt-auto mb-3 flex animate-fade flex-col items-center gap-2.5" aria-label="Application operations">
        {scanVisible && (
          <RailNotice notice={scan} problem={Boolean(status.error) && !status.running} onExpand={onExpand} />
        )}
        {bulk && batch && (
          <RailNotice
            notice={batch}
            title={bulk.total > 0 ? `${batch.title} (${bulk.settled}/${bulk.total})` : undefined}
            problem={bulk.phase === 'error' || bulk.phase === 'warning'}
            onExpand={onExpand}
          />
        )}
        {sweep && (
          <span
            className="grid size-11 place-items-center rounded-xl bg-panel"
            title={`${sweep.label} · ${sweep.checked}/${sweep.total}`}
            aria-label={`${sweep.label} · ${sweep.checked} of ${sweep.total} releases`}
          >
            <span className="size-4 animate-spin rounded-full border-2 border-sky/30 border-t-sky" />
          </span>
        )}
      </div>
    )
  }

  return (
    <div
      className="sidebar-status mt-auto mb-4 flex animate-fade flex-col gap-2.5 border-t border-line pb-4 pt-4"
      aria-label="Application operations"
    >
      {scanVisible && (
        <div className="rounded-xl border border-line bg-panel/70 px-3 py-3">
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2">
            <NoticeIcon notice={scan} compact />
            <div className="min-w-0">
              <div className="text-[0.8125rem] font-extrabold leading-snug text-ink wrap-anywhere">{scan.title}</div>
              <div className="mt-0.5 whitespace-pre-wrap text-[0.6875rem] leading-snug text-muted wrap-anywhere">
                {scan.detail}
              </div>
            </div>
            {!status.running && !status.webhook_scan.queued && (status.cancelled || scanCompleted) && (
              <button
                type="button"
                className="touch-target -mr-1 -mt-1 grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-muted hover:bg-panel-raised hover:text-ink"
                onClick={onDismissScan}
                aria-label={status.cancelled ? 'Dismiss scan cancellation' : 'Dismiss scan completion'}
              >
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
          {status.running && (
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-panel-raised">
              <ProgressFill percent={scan.percent} sliver={Boolean(status.total)} className="bg-accent" />
            </div>
          )}
          {status.running && (
            <button
              type="button"
              className={cx(
                buttonBase,
                'mt-2.5 w-full justify-center border-bad/35 bg-bad/10 text-bad hover:bg-bad/18',
              )}
              onClick={onCancelScan}
            >
              Cancel scan
            </button>
          )}
          {!status.running && status.error && (
            <>
              <div className="mt-2.5 flex flex-col gap-1.5">
                <button
                  type="button"
                  className={cx(buttonBase, 'w-full justify-center border-bad/35 bg-bad/10 text-bad hover:bg-bad/18')}
                  onClick={onRetryScan}
                >
                  <Icon name="refresh" size={14} />
                  Retry scan
                </button>
                <button
                  type="button"
                  className={cx(
                    buttonBase,
                    'w-full justify-center border-line bg-panel-raised text-ink hover:text-ink',
                  )}
                  onClick={onOpenConfig}
                >
                  <Icon name="settings" size={14} />
                  Configuration
                </button>
              </div>
              <OperationErrors label="Scan error details" message={status.error} compact />
            </>
          )}
          {!status.running && Object.keys(status.source_errors).length > 0 && (
            <button
              type="button"
              className={cx(buttonBase, 'mt-2.5 w-full justify-center border-warn/35 bg-warn/10 text-warn')}
              onClick={onOpenConfig}
            >
              Integration warning
            </button>
          )}
        </div>
      )}
      {bulk && batch && (
        <div className="rounded-xl border border-line bg-panel/70 px-3 py-3">
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2">
            <NoticeIcon notice={batch} compact />
            <div className="min-w-0">
              <div className="text-[0.8125rem] font-extrabold leading-snug text-ink wrap-anywhere">{batch.title}</div>
              <div className="mt-0.5 whitespace-pre-wrap text-[0.6875rem] leading-snug text-muted wrap-anywhere">
                {bulk.total > 0 && (
                  <span className="font-bold tabular-nums text-ink/80">
                    {bulk.settled}/{bulk.total}
                    {' · '}
                  </span>
                )}
                {batch.detail}
              </div>
            </div>
            {bulk.phase !== 'running' && (
              <button
                type="button"
                className="touch-target -mr-1 -mt-1 grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-muted hover:bg-panel-raised hover:text-ink"
                onClick={onDismissBulk}
                aria-label="Dismiss download status"
              >
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
          {bulk.phase === 'running' && bulk.total > 0 && (
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-panel-raised">
              <ProgressFill percent={batch.percent} className="bg-linear-to-r from-accent to-good" />
            </div>
          )}
          {onReviewBulk && (
            <button
              type="button"
              className={cx(
                buttonBase,
                'mt-2.5 w-full justify-center border-line bg-panel-raised text-ink hover:text-ink',
              )}
              onClick={onReviewBulk}
            >
              Review batch
            </button>
          )}
          {(bulk.phase === 'error' || Boolean(bulk.failures?.length)) && (
            <OperationErrors label="Download error details" message={bulk.message} failures={bulk.failures} compact />
          )}
        </div>
      )}
      {usenet?.running && <SweepRow usenet={usenet} className="px-1 pt-0.5" />}
    </div>
  )
}
