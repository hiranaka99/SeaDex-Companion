import { memo, useEffect, useRef, useSyncExternalStore } from 'react'
import type { Config } from '../types'
import { cx } from '../styles'
import Icon from './Icons'
import Modal from './Modal'
import { bulkDialog } from './bulk-dialog-styles'
import BulkPlanSummary from './BulkPlanSummary'
import { OutcomeLabel, ReleaseSummary, UsenetStatus } from './BulkReviewParts'
import type { BlockedRow, BulkReviewCommand, MethodView, ReadyRow, RowOutcome, UsenetLine } from '../bulk-review'
import { useBulkReview } from '../useBulkReview'
import type { BulkSession } from '../bulk-session'
import BulkScopeSelector from './BulkScopeSelector'

interface Props {
  open: boolean
  /** The bulk download session: what the review covers, its scope, and the batch it starts. */
  session: BulkSession
  /** Gives the send routes and whether release preferences name a target. */
  config: Config | null
  /**
   * Closes the review (the session's `close`); a batch being sent goes on in the background. A prop rather than a call
   * on `session`, as `deferredDialog` closes the review with it when the dialog's own script cannot be fetched.
   */
  onClose: () => void
}

type Dispatch = (command: BulkReviewCommand) => void

const STATUS_ROW: Partial<Record<RowOutcome, string>> = {
  success: 'border-good/50 bg-good/8',
  failure: 'border-bad/50 bg-bad/8',
  pending: 'border-accent/45 bg-accent/8',
  partial: 'border-warn/50 bg-warn/8',
}
const STATUS_TEXT: Partial<Record<RowOutcome, string>> = {
  success: 'text-good',
  failure: 'text-bad',
  pending: 'text-accent-bright',
  partial: 'text-warn',
}

function StatusIcon({ status }: { status: RowOutcome | null }) {
  if (status === 'success') return <Icon name="check" size={13} className="text-good" />
  if (status === 'failure') return <Icon name="alert" size={13} className="text-bad" />
  if (status === 'pending')
    return <span className="size-3 shrink-0 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
  if (status === 'partial') return <Icon name="alert" size={13} className="text-warn" />
  return null
}

function SeasonBadge({ season, part, className }: { season: string; part: string; className: string }) {
  return (
    <span className={className}>
      {season}
      {part && (
        <>
          {' '}
          <span className="ml-1.5 border-l border-line-strong pl-1.5">{part}</span>
        </>
      )}
    </span>
  )
}

function Usenet({ line }: { line: UsenetLine | null }) {
  return line ? <UsenetStatus row={line.row} loading={line.loading} planned={line.planned} /> : null
}

function MethodButtons({ row, method, dispatch }: { row: ReadyRow; method: MethodView | null; dispatch: Dispatch }) {
  if (!method) return null
  const { torrent, usenet } = method
  return (
    <span
      className="flex shrink-0 items-center gap-1"
      role="radiogroup"
      aria-label={`Download method for ${row.title}`}
    >
      <button
        type="button"
        role="radio"
        aria-checked={torrent.checked}
        disabled={torrent.disabled}
        title={torrent.title}
        onClick={() => dispatch({ type: 'pick', row: row.id, protocol: 'torrent' })}
        className={cx(
          'cursor-pointer rounded-md border px-2 py-1 text-[0.6875rem] font-bold',
          torrent.checked ? 'border-accent bg-accent/15 text-accent-bright' : 'border-line text-muted hover:text-ink',
          torrent.disabled && 'cursor-not-allowed opacity-50',
        )}
      >
        Torrent
      </button>
      {usenet && (
        <button
          type="button"
          role="radio"
          aria-checked={usenet.checked}
          disabled={usenet.disabled}
          title={usenet.title}
          onClick={() => dispatch({ type: 'pick', row: row.id, protocol: 'usenet' })}
          className={cx(
            'cursor-pointer rounded-md border px-2 py-1 text-[0.6875rem] font-bold',
            usenet.checked ? 'border-sky bg-sky/15 text-sky' : 'border-line text-muted hover:text-ink',
            usenet.disabled && 'cursor-not-allowed opacity-50',
          )}
        >
          Usenet
        </button>
      )}
    </span>
  )
}

function Notes({ notes }: { notes: string[] }) {
  return notes.map(note => (
    <span key={note} className="basis-full text-xs font-semibold text-warn">
      {note}
    </span>
  ))
}

// Each row re-renders only when the store gives it a new row object, which it does only for a row whose data changed.

/** A row with one release on offer. */
const SingleRow = memo(function SingleRow({
  row,
  locked,
  dispatch,
}: {
  row: ReadyRow
  locked: boolean
  dispatch: Dispatch
}) {
  const { status } = row.outcome
  return (
    <label
      data-review-row={row.id}
      className={cx(
        bulkDialog.row,
        bulkDialog.offscreenRow,
        locked ? 'cursor-default' : 'cursor-pointer',
        status && STATUS_ROW[status],
        !status &&
          (row.skipped ? 'border-warn/40 bg-warn/6' : row.included ? bulkDialog.rowSelected : bulkDialog.rowUnchecked),
      )}
    >
      <input
        type="checkbox"
        disabled={locked}
        className="size-3.5 shrink-0 accent-good"
        checked={row.included}
        onChange={event => dispatch({ type: 'include', row: row.id, included: event.target.checked })}
      />
      <StatusIcon status={status} />
      <span className={cx('font-semibold', (status && STATUS_TEXT[status]) || 'text-ink')}>{row.title}</span>
      <SeasonBadge season={row.season} part={row.part} className={bulkDialog.seasonBadge} />
      {row.sizes && (
        <span
          className="ml-auto flex items-center gap-1.5 tabular-nums"
          title={row.release ? `${row.release.releaseGroup} · ${row.release.tracker}` : undefined}
        >
          <span className="text-ink/70" title="Current local size">
            {row.sizes.local ?? '—'}
          </span>
          <span className="text-ink/60">→</span>
          <span className="font-bold text-ink" title="Selected release size">
            {row.sizes.size}
          </span>
          {row.sizes.delta && <span className="text-ink/60">({row.sizes.delta})</span>}
        </span>
      )}
      <MethodButtons row={row} method={row.method} dispatch={dispatch} />
      {row.release && (
        <span className="basis-full">
          <ReleaseSummary release={row.release} />
        </span>
      )}
      <Usenet line={row.usenet} />
      <Notes notes={row.notes} />
      <OutcomeLabel status={status} protocols={row.outcome.protocols} />
    </label>
  )
})

/** A row offering several releases, one of which the person picks. */
const ChoiceRow = memo(function ChoiceRow({
  row,
  locked,
  dispatch,
}: {
  row: ReadyRow
  locked: boolean
  dispatch: Dispatch
}) {
  const choice = row.choice
  if (!choice) return null
  const { status } = row.outcome
  return (
    <div
      data-review-row={row.id}
      className={cx(
        'overflow-hidden rounded-lg border transition-colors',
        bulkDialog.offscreenRow,
        (status && STATUS_ROW[status]) ||
          (choice.pending
            ? 'border-warn/55 bg-warn/8'
            : row.included
              ? bulkDialog.rowSelected
              : bulkDialog.rowUnchecked),
      )}
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <label className="touch-target grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg hover:bg-panel-raised">
          <input
            type="checkbox"
            disabled={locked}
            className="size-4 accent-good"
            checked={row.included}
            onChange={event => dispatch({ type: 'include', row: row.id, included: event.target.checked })}
            aria-label={`Include ${row.title} · ${row.season}${row.part ? ` · ${row.part}` : ''}`}
          />
        </label>
        <button
          type="button"
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 text-left text-xs"
          onClick={() => dispatch({ type: 'expand', row: row.id })}
          aria-expanded={choice.expanded}
        >
          <StatusIcon status={status} />
          <span className={cx('font-semibold', (status && STATUS_TEXT[status]) || 'text-ink')}>{row.title}</span>
          <SeasonBadge season={row.season} part={row.part} className={bulkDialog.seasonBadge} />
          {choice.chosen ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 text-xs font-extrabold text-accent-bright">
              <Icon name="check" size={12} />
              Selected
            </span>
          ) : (
            <span
              className={cx(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-extrabold',
                row.included ? 'border-warn/45 bg-warn/15 text-warn' : 'border-line-strong bg-canvas-soft text-muted',
              )}
            >
              <Icon name="alert" size={12} />
              Choose 1 of {choice.count}
            </span>
          )}
          {row.release && (
            <span className="basis-full">
              <ReleaseSummary release={row.release} />
            </span>
          )}
          <Usenet line={row.usenet} />
          <OutcomeLabel status={status} protocols={row.outcome.protocols} />
          <span className="ml-auto flex items-center gap-1.5">
            {row.release && row.sizes && (
              <span
                className="flex items-center gap-1.5 tabular-nums"
                title={`${row.release.releaseGroup} · ${row.release.tracker}`}
              >
                {row.sizes.local && (
                  <>
                    <span className="text-ink/70" title="Current local size">
                      {row.sizes.local}
                    </span>
                    <span className="text-ink/60">→</span>
                  </>
                )}
                <span className="font-bold text-ink">{row.sizes.size}</span>
              </span>
            )}
            <Icon
              name="chevron-right"
              size={15}
              className={cx('shrink-0 text-muted transition-transform', choice.expanded ? 'rotate-90' : '')}
            />
          </span>
        </button>
        <MethodButtons row={row} method={row.method} dispatch={dispatch} />
        <Notes notes={row.notes} />
      </div>
      {choice.expanded && (
        <div className="border-t border-line px-3 py-3">
          <div className="grid gap-2 sm:grid-cols-2">
            {choice.options.map(option => (
              <label
                key={option.index}
                className={cx(
                  'flex items-start gap-2.5 rounded-lg border p-3 transition-colors',
                  locked ? 'cursor-default' : 'cursor-pointer',
                  option.checked ? 'border-accent bg-accent/10' : 'border-line bg-panel hover:border-line-strong',
                )}
              >
                <input
                  type="radio"
                  disabled={locked}
                  name={row.id}
                  className="mt-0.5 accent-accent"
                  checked={option.checked}
                  onChange={() => dispatch({ type: 'choose', row: row.id, option: option.index })}
                />
                <span className="min-w-0 flex-1">
                  <ReleaseSummary release={option.release} />
                  <span className="mt-1 block text-xs font-bold text-ink">{option.size}</span>
                  <Usenet line={option.usenet} />
                </span>
              </label>
            ))}
          </div>
          <div className="mt-2.5 whitespace-pre-line break-words text-xs leading-relaxed text-ink/75">
            <span className="font-bold text-ink">Note:</span> {choice.note}
          </div>
        </div>
      )}
    </div>
  )
})

const UnavailableRow = memo(function UnavailableRow({
  row,
  locked,
  dispatch,
}: {
  row: BlockedRow
  locked: boolean
  dispatch: Dispatch
}) {
  return (
    <div
      data-review-row={row.id}
      className={cx(
        'flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warn/25 bg-warn/6 px-3 py-2 text-xs',
        bulkDialog.offscreenRow,
      )}
    >
      {row.exclusion && (
        <label className="touch-target inline-flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            disabled={locked}
            className="size-4 accent-good"
            checked={row.exclusion.included}
            onChange={event => dispatch({ type: 'include', row: row.id, included: event.target.checked })}
            aria-label={`Include unavailable Usenet choice · ${row.title}`}
          />
          <span>
            {row.exclusion.included ? 'Selected Usenet source unavailable. Uncheck to exclude.' : 'Excluded from batch'}
          </span>
        </label>
      )}
      <span className="font-semibold text-ink">{row.title}</span>
      <SeasonBadge
        season={row.season}
        part={row.part}
        className="rounded border border-warn/25 px-1.5 py-0.5 text-xs font-extrabold text-warn"
      />
      <span className="ml-auto min-w-0 truncate text-muted" title={row.sources.title}>
        {row.sources.label}
      </span>
      {row.usenet.map((line, index) => (
        <Usenet key={index} line={line} />
      ))}
    </div>
  )
})

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

export default function BulkDownloadDialog({ open, session, config, onClose }: Props) {
  const bulk = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const { results } = bulk
  const busy = bulk.busy === 'start'
  // The review reads the batch the session started itself; a closed review re-renders nothing as it runs.
  const { view, dispatch } = useBulkReview(open, results, config, session.submission)
  const cancelRef = useRef<HTMLButtonElement>(null)
  // The store opens the review a layout effect after `open` turns true, so focus follows what it shows.
  const shown = open && view.open
  useEffect(() => {
    if (shown) cancelRef.current?.focus()
  }, [shown, results])

  if (!shown) return null
  const { locked, stage, footer, start, confirmation } = view

  return (
    <Modal open={open} labelledBy="bulk-download-title" onClose={onClose}>
      <section className={cx(bulkDialog.shell, 'max-w-3xl')} aria-busy={busy}>
        <header className={bulkDialog.header}>
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-good/12 text-good">
            <Icon name="download" size={19} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="bulk-download-title" className="m-0 text-lg font-extrabold">
              Review bulk downloads
            </h2>
          </div>
          <button
            type="button"
            className={bulkDialog.closeButton}
            onClick={onClose}
            aria-label={busy ? 'Continue batch in background' : 'Close'}
          >
            <Icon name="close" size={18} />
          </button>
          <p className="m-0 basis-full text-sm text-muted">
            {stage === 'sending'
              ? 'Sending your fixed selection to the download clients. Closing this review keeps the batch running in the background.'
              : stage === 'finished'
                ? 'Review the submitted selection and each outcome below. Operation Center shows the batch results and any error details.'
                : 'Choose a release and download method for each upgrade. Episode numbers show which files will be sent.'}
          </p>
        </header>

        <div className={bulkDialog.body}>
          <BulkScopeSelector
            value={bulk.scope}
            onChange={session.setScope}
            filteredCount={bulk.counts.filtered}
            allCount={bulk.counts.all}
            description={bulk.description}
            disabled={bulk.scopeLocked}
          />
          <div className="flex flex-wrap gap-2 text-xs font-bold">
            <button
              type="button"
              className={cx(
                'touch-target cursor-pointer rounded-full border px-3 py-1.5 transition-colors',
                view.view === 'ready'
                  ? 'border-good/60 bg-good/25 text-ink'
                  : 'border-good/30 bg-good/10 text-ink hover:bg-good/18',
              )}
              onClick={() => dispatch({ type: 'view', view: 'ready' })}
              aria-pressed={view.view === 'ready'}
            >
              {view.counts.eligible} eligible
            </button>
            {view.counts.unavailable !== null && (
              <button
                type="button"
                className={cx(
                  'touch-target cursor-pointer rounded-full border px-3 py-1.5 transition-colors',
                  view.view === 'unavailable'
                    ? 'border-warn/60 bg-warn/25 text-ink'
                    : 'border-warn/30 bg-warn/10 text-ink hover:bg-warn/18',
                )}
                onClick={() => dispatch({ type: 'view', view: 'unavailable' })}
                aria-pressed={view.view === 'unavailable'}
              >
                {view.counts.unavailable} unavailable
              </button>
            )}
            {view.counts.eligible > 0 && (
              <div className="ml-auto flex gap-2">
                <button
                  type="button"
                  className="touch-target cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 rounded-full border border-accent/50 bg-accent/15 px-3 py-1.5 font-extrabold text-accent-bright transition-colors hover:bg-accent/25"
                  disabled={!view.presets.include}
                  onClick={() => dispatch({ type: 'include-all', included: true })}
                >
                  Check all
                </button>
                <button
                  type="button"
                  className="touch-target cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 rounded-full border border-line-strong bg-panel px-3 py-1.5 text-ink transition-colors hover:border-ink/25 hover:bg-canvas-soft"
                  disabled={!view.presets.include}
                  onClick={() => dispatch({ type: 'include-all', included: false })}
                >
                  Uncheck all
                </button>
              </div>
            )}
            {view.methodChoice && (
              <div className="flex gap-2">
                <button
                  type="button"
                  className="touch-target cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 rounded-full border border-accent/50 bg-accent/12 px-3 py-1.5 font-extrabold text-accent-bright transition-colors hover:bg-accent/20"
                  disabled={!view.presets.torrent}
                  title="Use qBittorrent for every eligible group"
                  onClick={() => dispatch({ type: 'pick-all', protocol: 'torrent' })}
                >
                  All torrents
                </button>
                <button
                  type="button"
                  className="touch-target cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 rounded-full border border-sky/50 bg-sky/12 px-3 py-1.5 font-extrabold text-sky transition-colors hover:bg-sky/20"
                  disabled={!view.presets.usenet}
                  title="Use SABnzbd wherever the release is on Usenet, or can be searched and checked there"
                  onClick={() => dispatch({ type: 'pick-all', protocol: 'usenet' })}
                >
                  All Usenet where available
                </button>
              </div>
            )}
          </div>
          {view.notices.refreshing && (
            <p className="m-0 text-xs text-muted" role="status">
              Refreshing Usenet availability. Known cached sources remain available; unchecked sources are still
              checking.
            </p>
          )}
          {view.notices.checks && (
            <p className="m-0 text-xs text-muted" role="status">
              {view.notices.checks}
            </p>
          )}
          {view.notices.usage && <p className="m-0 text-xs text-muted wrap-anywhere">{view.notices.usage}</p>}
          {view.notices.error && (
            <p className="m-0 text-xs text-warn wrap-anywhere" role="status">
              Usenet refresh failed: {view.notices.error}. Last-known availability remains visible. Refresh the review
              to try again.
            </p>
          )}
          {view.refresh && (
            <button
              type="button"
              className="touch-target self-start cursor-pointer rounded-lg px-2 py-1 text-xs font-bold text-accent-bright hover:bg-accent/10 disabled:opacity-50"
              disabled={locked}
              onClick={() => dispatch({ type: 'refresh' })}
            >
              Refresh review
            </button>
          )}

          {view.view === 'ready' && (
            <section>
              {view.ready.length ? (
                <div className="space-y-1.5">
                  {view.ready.map(row =>
                    row.choice ? (
                      <ChoiceRow key={row.id} row={row} locked={locked} dispatch={dispatch} />
                    ) : (
                      <SingleRow key={row.id} row={row} locked={locked} dispatch={dispatch} />
                    ),
                  )}
                </div>
              ) : (
                <p className="m-0 text-xs text-muted">{view.emptyText}</p>
              )}
            </section>
          )}

          {view.view === 'ready' && view.ready.length > 0 && (
            <BulkPlanSummary
              {...view.plan}
              onWholeSource={value => dispatch({ type: 'acknowledge', what: 'whole_source', value })}
              onDiskSpace={value => dispatch({ type: 'acknowledge', what: 'disk_space', value })}
            />
          )}
          {view.view === 'unavailable' && (
            <section>
              <h3 className="mb-3 text-xs font-extrabold tracking-[0.12em] text-warn uppercase">
                Not downloadable right now
              </h3>
              <div className="space-y-1.5">
                {view.blocked.map(row => (
                  <UnavailableRow key={row.id} row={row} locked={locked} dispatch={dispatch} />
                ))}
                {view.skipped.map(row => (
                  <div
                    key={row.id}
                    className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warn/25 bg-warn/6 px-3 py-2 text-xs"
                  >
                    <span className="font-semibold text-ink">{row.title}</span>
                    <span className="rounded border border-warn/25 px-1.5 py-0.5 text-xs font-extrabold text-warn">
                      {row.season}
                    </span>
                    <span className="ml-auto min-w-0 text-muted">{row.reason}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        <footer className={bulkDialog.footer}>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            {footer && footer.pendingChoices > 0 && (
              <span className="inline-flex items-center gap-1 font-bold text-warn">
                <Icon name="alert" size={13} />
                Resolve {plural(footer.pendingChoices, 'release choice')} first
              </span>
            )}
            {footer && footer.unavailableChoices > 0 && (
              <span className="inline-flex items-center gap-1 font-bold text-warn">
                <Icon name="alert" size={13} />
                Resolve {plural(footer.unavailableChoices, 'unavailable Usenet choice')} or exclude them
              </span>
            )}
            {footer && footer.skipped > 0 && (
              <span className="text-muted">{plural(footer.skipped, 'selected row')} will be skipped</span>
            )}
          </span>
          <div className={bulkDialog.footerActions}>
            {view.progress ? (
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                <span className="text-xs text-muted" role="status">
                  Sending… {view.progress.settled}/{view.progress.total}
                </span>
                <button
                  type="button"
                  className="touch-target inline-flex items-center gap-2 rounded-control border border-accent/35 bg-accent/12 px-4 py-2.5 text-sm font-bold text-accent-bright transition-colors"
                  onClick={onClose}
                >
                  Continue in background
                </button>
              </div>
            ) : (
              <>
                <button
                  ref={cancelRef}
                  type="button"
                  className={bulkDialog.neutralButton}
                  onClick={onClose}
                  disabled={busy}
                >
                  {stage === 'finished' ? 'Close' : 'Cancel'}
                </button>
                {stage !== 'finished' && (
                  <button
                    type="button"
                    className={bulkDialog.downloadButton}
                    onClick={() => confirmation && void session.start(confirmation.planId, confirmation.acknowledge)}
                    disabled={start.disabled}
                    title={start.title}
                  >
                    {busy ? (
                      <span className="size-4 animate-spin rounded-full border-2 border-good/35 border-t-good" />
                    ) : (
                      <Icon name="download" size={17} />
                    )}
                    Start {start.units || ''} download{start.units === 1 ? '' : 's'}
                  </button>
                )}
              </>
            )}
          </div>
        </footer>
      </section>
    </Modal>
  )
}
