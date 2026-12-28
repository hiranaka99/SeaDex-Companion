import { Spinner } from './ui/spinner'
import type { BulkReviewView } from '../bulk-review'
import { protocolClientNames } from '../download-entry'
import { cx } from '../styles'
import { formatBytes } from '../utils'
import { nearExactNote } from '../usenet-review'
import Icon from './Icons'
import { DiskLine, spaceAckDetail } from './PlanReview'

type Props = BulkReviewView['plan'] & {
  onWholeSource: (acknowledged: boolean) => void
  onDiskSpace: (acknowledged: boolean) => void
}

type Verdict = 'checking' | 'failed' | 'low' | 'unverified' | 'ok' | 'idle'

const VERDICT_BOX: Record<Verdict, string> = {
  checking: 'border-accent/35 bg-accent/6',
  failed: 'border-warn/40 bg-warn/6',
  low: 'border-bad/45 bg-bad/6',
  unverified: 'border-warn/40 bg-warn/6',
  ok: 'border-good/35 bg-good/6',
  idle: 'border-line bg-canvas-soft',
}
const VERDICT_TEXT: Record<Verdict, string> = {
  checking: 'text-accent-bright',
  failed: 'text-warn',
  low: 'text-bad',
  unverified: 'text-warn',
  ok: 'text-good',
  idle: 'text-muted',
}
const VERDICT_LABEL: Record<Verdict, string> = {
  checking: 'Checking…',
  failed: 'Check failed',
  low: 'Low space',
  unverified: 'Needs acknowledgement',
  ok: 'Space available',
  idle: 'Nothing new to send',
}

export default function BulkPlanSummary({
  growth,
  selectionCount,
  preflight,
  error,
  checking,
  finished,
  wholeSource,
  diskSpace,
  onWholeSource,
  onDiskSpace,
}: Props) {
  const newUnits = (preflight?.new_torrents || 0) + (preflight?.new_nzbs || 0)
  const lowSpace = preflight?.disk_space.some(check => check.sufficient === false)
  const unverifiedSpace = preflight?.requires_space_ack === true
  const verdict: Verdict = checking
    ? 'checking'
    : error
      ? 'failed'
      : lowSpace
        ? 'low'
        : unverifiedSpace
          ? 'unverified'
          : newUnits > 0
            ? 'ok'
            : 'idle'
  const needsWhole = preflight?.requires_whole_ack === true
  const needsSpace = preflight?.requires_space_ack === true
  const nearExact = nearExactNote(preflight)
  const sizeText = preflight
    ? `${preflight.approximate_bytes ? '≈ ' : ''}${formatBytes(preflight.total_new_bytes) || '0 B'}${preflight.unknown_bytes ? ' + unknown' : ''}`
    : ''
  const existingIn = protocolClientNames(
    (preflight?.units ?? []).flatMap(unit =>
      unit.status === 'existing' ? [unit.existing_protocol ?? unit.protocol] : [],
    ),
  )
  return (
    <>
      <dl className="plan-totals">
        <div>
          <dt className="text-xs text-muted">Selected releases</dt>
          <dd className="text-sm font-bold text-accent-bright tabular-nums">{selectionCount}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">New torrents</dt>
          <dd className="text-sm font-bold tabular-nums">{preflight?.new_torrents ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">New NZBs</dt>
          <dd className="text-sm font-bold tabular-nums">{preflight?.new_nzbs ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">New download size</dt>
          <dd
            className={cx(
              'text-sm font-bold tabular-nums',
              preflight?.unknown_bytes ? 'text-warn' : 'text-accent-bright',
            )}
            data-testid="bulk-download-size"
          >
            {checking ? 'Checking…' : preflight ? sizeText : '—'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">Est. library change</dt>
          <dd className="text-sm font-bold tabular-nums">
            {growth === null ? 'Unknown' : `${growth > 0 ? '+' : ''}${formatBytes(growth) || '0 B'}`}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">Already in {existingIn}</dt>
          <dd className={cx('text-sm font-bold tabular-nums', error ? 'text-warn' : 'text-ink')}>
            {checking || error ? '—' : (preflight?.existing_units ?? 0)}
          </dd>
        </div>
      </dl>
      {!finished && !selectionCount && (
        <p className="text-sm text-muted">Select the upgrades you want to see their size and free space.</p>
      )}
      {!finished && selectionCount > 0 && (
        <section
          className={cx('space-y-2 rounded-xl border p-3 text-xs transition-colors', VERDICT_BOX[verdict])}
          aria-label="Download storage and scope"
          aria-live="polite"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold">Storage</h3>
            <span className={cx('inline-flex items-center gap-1.5 font-semibold', VERDICT_TEXT[verdict])}>
              {checking ? (
                <Spinner size="xs" />
              ) : (
                <Icon name={error || lowSpace || unverifiedSpace ? 'alert' : 'check'} size={13} />
              )}
              {VERDICT_LABEL[verdict]}
            </span>
          </div>
          {error && (
            <p className="m-0 text-warn">Check unavailable: {error}. Run the review again before starting the batch.</p>
          )}
          {preflight?.disk_space.length ? (
            <ul className="m-0 divide-y divide-line">
              {preflight.disk_space.map((check, index) => (
                <DiskLine key={`${check.client}-${index}`} check={check} showRemaining />
              ))}
            </ul>
          ) : (
            !checking &&
            !error && <p className="m-0 text-muted">No disk-space data available from the configured clients.</p>
          )}
          {preflight?.approximate_bytes && (
            <p className="m-0 text-muted">
              Usenet sizes are estimates from the indexers; repair and unpacking need extra room.
            </p>
          )}
          {nearExact && <p className="m-0 text-muted">{nearExact}</p>}
          {needsWhole && (
            <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-lg border border-warn/40 bg-warn/8 p-3 text-warn">
              <input
                type="checkbox"
                className="mt-0.5 size-4 shrink-0 accent-warn"
                checked={wholeSource}
                onChange={event => onWholeSource(event.target.checked)}
              />
              <span className="min-w-0">
                <span className="block font-bold">Download whole Usenet sources</span>
                <span className="mt-0.5 block text-[0.6875rem] text-muted">
                  Usenet sources cannot be split per episode. Files beyond the selected episodes will also be
                  downloaded.
                </span>
              </span>
            </label>
          )}
          {needsSpace && (
            <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-lg border border-warn/40 bg-warn/8 p-3 text-warn">
              <input
                type="checkbox"
                className="mt-0.5 size-4 shrink-0 accent-warn"
                checked={diskSpace}
                onChange={event => onDiskSpace(event.target.checked)}
              />
              <span className="min-w-0">
                <span className="block font-bold">Continue without confirmed free space</span>
                <span className="mt-0.5 block text-[0.6875rem] text-muted">{spaceAckDetail(preflight)}</span>
              </span>
            </label>
          )}
        </section>
      )}
    </>
  )
}
