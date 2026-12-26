import type { Release } from '../types'
import type { ReadyRow, RowOutcome, UsenetLine } from '../bulk-review'
import { cx } from '../styles'
import { displayDateTime } from '../datetime'
import { checkBlockedReason, describeUsenet, proofLabel } from '../usenet-review'
import Icon from './Icons'
import ReleaseTags from './ReleaseTags'
import { releaseTags } from '../utils'
import { protocolClientNames } from '../download-entry'

export function PlanTags({ release }: { release: Release }) {
  const tags = releaseTags(release).filter(tag => tag && tag !== release.quality)
  return (
    tags.length > 0 && (
      <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
        <ReleaseTags tags={tags} />
      </span>
    )
  )
}

export function ReleaseSummary({ release }: { release: Release }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1.5 text-xs wrap-anywhere">
      <span className="inline-flex items-baseline gap-1.5">
        <span className="shrink-0 text-muted">Group</span>
        <strong className="font-semibold text-ink">{release.releaseGroup}</strong>
      </span>
      {release.quality && (
        <span className="inline-flex items-baseline gap-1.5">
          <span className="text-muted">Quality</span>
          <span className="text-ink/85">{release.quality}</span>
        </span>
      )}
      <PlanTags release={release} />
    </span>
  )
}

const OUTCOMES: Record<RowOutcome, { tone: string; copy: (clients: string) => string }> = {
  success: { tone: 'text-good', copy: clients => `Sent to ${clients}` },
  existing: { tone: 'text-muted', copy: clients => `Already in ${clients}` },
  partial: {
    tone: 'text-warn',
    copy: () => 'Partly sent. The reason is under Error details in the download status.',
  },
  failure: {
    tone: 'text-bad',
    copy: () => 'Could not be added. The reason is under Error details in the download status.',
  },
  pending: { tone: 'text-accent-bright', copy: clients => `Waiting for ${clients}` },
}

export function OutcomeLabel({ status, protocols }: ReadyRow['outcome']) {
  if (!status) return null
  const { tone, copy } = OUTCOMES[status]
  return <span className={cx('basis-full text-xs font-semibold', tone)}>{copy(protocolClientNames(protocols))}</span>
}

export function UsenetStatus({ row, loading, planned }: UsenetLine) {
  if (!row)
    return (
      <span className="basis-full text-xs text-muted">
        {loading ? 'Checking Usenet sources…' : 'Usenet: not checked'}
      </span>
    )
  const tone =
    row.aggregate === 'available' ? 'text-good' : row.aggregate === 'lookup_failed' ? 'text-warn' : 'text-ink/85'
  const blocked = row.refreshing ? null : checkBlockedReason(row)
  return (
    <span className="basis-full block min-w-0 border-t border-line/70 pt-2.5 text-xs wrap-anywhere">
      <span className="flex flex-wrap items-start gap-x-6 gap-y-2">
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="text-muted">Availability</span>
          <span className={cx('font-semibold', tone)}>
            {row.aggregate === 'available' && planned ? proofLabel(planned) : describeUsenet(row, true)?.label}
          </span>
        </span>
        {row.checked_at && (
          <>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-muted">Cache</span>
              <span className="text-ink/85">{row.stale ? 'Last-known cached result' : 'Cached result'}</span>
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-muted">Last checked</span>
              <time className="tabular-nums text-ink/85" dateTime={row.checked_at}>
                {displayDateTime(row.checked_at)}
              </time>
            </span>
          </>
        )}
        {row.aggregate !== 'not_checked' && (row.refreshing || loading) && (
          <span className="inline-flex items-center gap-1.5 self-end text-muted">
            <Icon name="refresh" size={12} />
            Refreshing…
          </span>
        )}
      </span>
      {blocked && (
        <span className="mt-2.5 flex items-start gap-2 text-warn">
          <span className="mt-0.5 shrink-0">
            <Icon name="alert" size={14} />
          </span>
          <span className="min-w-0 max-w-prose leading-relaxed">{blocked}</span>
        </span>
      )}
      {row.refresh_error && (
        <span className="mt-2.5 flex items-start gap-2 text-warn">
          <span className="mt-0.5 shrink-0">
            <Icon name="alert" size={14} />
          </span>
          <span className="min-w-0">
            <strong className="block font-semibold">Refresh failed</strong>
            <span className="mt-0.5 block max-w-prose leading-relaxed">{row.refresh_error}</span>
          </span>
        </span>
      )}
    </span>
  )
}
