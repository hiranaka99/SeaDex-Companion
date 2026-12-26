import { ARR_NAMES } from '../../../shared/arr-instances.js'
import type { UsenetPrefetchProgress } from '../../../shared/contracts.js'
import { type Status } from '../types'
import { cx } from '../styles'
import { displayDateTime } from '../datetime'
import { usenetPauseText } from '../utils'
import { sweepProgress } from '../usenet-review'
import Icon, { type IconName } from './Icons'
import ProgressFill from './ProgressFill'
import type { BulkOperationState } from '../bulk-operation'

type NoticeTone = 'busy' | 'good' | 'warn' | 'bad'

export interface OperationNotice {
  title: string
  detail: string
  tone: NoticeTone
  icon: IconName
  running: boolean
  percent: number
}

export const NOTICE_TEXT: Record<NoticeTone, string> = {
  busy: 'text-accent-bright',
  good: 'text-good',
  warn: 'text-warn',
  bad: 'text-bad',
}
const NOTICE_CHIP: Record<NoticeTone, string> = {
  busy: 'bg-accent/12 text-accent-bright',
  good: 'bg-good/12 text-good',
  warn: 'bg-warn/12 text-warn',
  bad: 'bg-bad/12 text-bad',
}

const percentOf = (done: number, total: number) => (total ? Math.min(100, Math.round((done / total) * 100)) : 0)

export function isScanNoticeVisible(
  status: Status,
  scanCompleted: string | null,
  scanCancelledDismissed: boolean,
): boolean {
  return (
    status.running ||
    Boolean(status.error) ||
    (status.cancelled && !scanCancelledDismissed) ||
    Boolean(scanCompleted) ||
    status.webhook_scan.queued
  )
}

export function scanNotice(status: Status, scanCompleted: string | null): OperationNotice {
  const { queued, sources } = status.webhook_scan
  const base = { running: false, percent: 0 }
  if (status.running) {
    const percent = percentOf(status.progress, status.total)
    const detail = status.total ? `${status.progress}/${status.total} titles · ${percent}%` : 'Preparing scan…'
    return {
      title: status.message || 'Scanning library…',
      detail: queued ? `${detail} · another scan is queued` : detail,
      tone: 'busy',
      icon: 'refresh',
      running: true,
      percent,
    }
  }
  if (queued)
    return sources.length
      ? {
          ...base,
          title: 'Scan queued',
          detail: `Starts shortly after changes in ${sources.map(source => ARR_NAMES[source]).join(' and ')}`,
          tone: 'busy',
          icon: 'clock',
        }
      : {
          ...base,
          title: 'Import check queued',
          detail: 'Starts shortly to check whether a finished download was imported',
          tone: 'busy',
          icon: 'clock',
        }
  if (status.cancelled)
    return {
      ...base,
      title: 'Scan cancelled',
      detail: 'Previous complete results were preserved',
      tone: 'bad',
      icon: 'alert',
    }
  if (status.error)
    return {
      ...base,
      title: 'Scan failed',
      detail: 'Review the error details or check your integrations.',
      tone: 'bad',
      icon: 'alert',
    }
  return {
    ...base,
    title: 'Scan complete',
    detail: `Completed ${displayDateTime(scanCompleted)}`,
    tone: 'good',
    icon: 'check',
  }
}

const BULK_PHASES: Record<BulkOperationState['phase'], { label: string; tone: NoticeTone }> = {
  running: { label: 'In progress', tone: 'busy' },
  success: { label: 'Complete', tone: 'good' },
  warning: { label: 'Completed with issues', tone: 'warn' },
  error: { label: 'Failed', tone: 'bad' },
}

export function bulkNotice(bulk: BulkOperationState): OperationNotice {
  const { label, tone } = BULK_PHASES[bulk.phase]
  return {
    title: `${bulk.action === 'start' ? 'Downloads' : 'Download cancellation'} · ${label}`,
    detail: bulk.phase === 'error' ? 'Review the error details before retrying.' : bulk.message,
    tone,
    icon: bulk.phase === 'success' ? 'check' : 'alert',
    running: bulk.phase === 'running',
    percent: percentOf(bulk.settled, bulk.total),
  }
}

export function NoticeIcon({ notice, compact }: { notice: OperationNotice; compact?: boolean }) {
  return (
    <span
      className={cx(
        'grid shrink-0 place-items-center rounded-lg',
        compact ? 'size-7' : 'size-8',
        NOTICE_CHIP[notice.tone],
      )}
    >
      {notice.running ? (
        <span
          className={cx(
            'animate-spin rounded-full border-2 border-accent/30 border-t-accent',
            compact ? 'size-3.5' : 'size-4',
          )}
        />
      ) : (
        <Icon name={notice.icon} size={compact ? 15 : 17} />
      )}
    </span>
  )
}

export function OperationErrors({
  label,
  message,
  failures,
  compact,
}: {
  label: string
  message: string
  failures?: BulkOperationState['failures']
  compact?: boolean
}) {
  return (
    <details className={cx('text-xs', compact ? 'mt-2' : 'mt-3 border-t border-bad/25 pt-2')}>
      <summary className="touch-target w-fit cursor-pointer rounded-md py-1 font-semibold text-ink">
        Error details
      </summary>
      <div
        className={cx(
          'operation-diagnostics app-scrollbar overflow-y-auto whitespace-pre-wrap text-muted wrap-anywhere',
          compact ? 'mt-1 text-[0.6875rem]' : 'mt-2',
        )}
        tabIndex={0}
        role="region"
        aria-label={label}
      >
        {failures?.length ? (
          <ul className="m-0 space-y-2 pl-4">
            {failures.map((failure, index) => (
              <li key={index}>
                <strong className="text-ink">{failure.label}</strong>: {failure.error}
              </li>
            ))}
          </ul>
        ) : (
          message
        )}
      </div>
    </details>
  )
}

export function SweepRow({ usenet, className }: { usenet: UsenetPrefetchProgress; className: string }) {
  const sweep = sweepProgress(usenet)
  return (
    <div className={className}>
      <div className="flex items-center gap-2">
        <span
          className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-sky/30 border-t-sky"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 text-xs font-semibold text-muted">{sweep.label}</span>
        <span className="shrink-0 text-[0.6875rem] font-bold tabular-nums text-muted-dim">
          {sweep.checked}/{sweep.total}
        </span>
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-panel-raised">
        <ProgressFill percent={percentOf(sweep.checked, sweep.total)} className="bg-sky" />
      </div>
      <div className="mt-1 text-[0.6875rem] text-muted-dim">{usenetPauseText(usenet.paused) ?? sweep.detail}</div>
    </div>
  )
}
