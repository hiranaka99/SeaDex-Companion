import { memo, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react'
import * as api from '../api'
import { type LibraryFilterRequest, type ResultItem, type ScanHistoryChange, type ScanHistoryEntry } from '../types'
import Icon from './Icons'
import { buttonBase, control, cx } from '../styles'
import { displayDateTime } from '../datetime'
import { sourceNameOf } from '../../../shared/arr-instances'
import { STATUS_PRESENTATION } from '../status-presentation'
import { savedHistoryStatus } from '../../../shared/season-status'
import {
  changeTypeLabel,
  currentResultLookup,
  groupChanges,
  HISTORY_ROW_PAGE,
  historyDetails,
  historyQueryMatcher,
  historyStatus,
  pluralize,
  scanStatusTotals,
  scanTimes,
  sectionRows,
  summarizeChanges,
  summaryJumpLimit,
  upgradeSeasonCount,
  visitDigest,
  type HistoryRow,
} from '../history'
import LazyDetails from './LazyDetails'
import ReleaseChangeLine from './ReleaseChangeLine'

interface Props {
  active: boolean
  results: ResultItem[]
  /** True until the library results have loaded once. */
  resultsLoading: boolean
  resultsError: string
  /** When the last scan finished, as the status reports it; the shown history is read again once it changes. */
  lastRun: string | null
  /** A scan is running: the history is read again once it ends. */
  scanRunning: boolean
  /** A scan or bulk download is already running. */
  scanDisabled: boolean
  onScan: () => void
  onOpenResult: (key: string) => void
  onOpenLibrary: (filter: LibraryFilterRequest) => void
  onOpenLog: () => void
}
type ScanView = 'all' | 'changes' | 'attention'
const SCAN_VIEWS: ScanView[] = ['all', 'changes', 'attention']

const SCAN_PAGE = 10
const ROW_PAGE = HISTORY_ROW_PAGE
/** How long typing must pause before the search reaches the address. */
const SEARCH_ADDRESS_DELAY_MS = 250
const SEEN_KEY = 'seadex-history-seen'
/** One hidden description shared by every title link, so screen readers hear where a title leads. */
const OPEN_HINT_ID = 'history-open-hint'
const summaryTone: Record<string, string> = {
  regression: 'text-bad',
  upgrade: 'text-accent-bright',
  resolved: 'text-good',
  changed: 'text-ink',
  new: 'text-sky',
  removed: 'text-muted',
}
/** Header totals open the library with the matching filter; "uncovered" is counted with "missing" there. */
const totalFilters: Record<string, LibraryFilterRequest> = {
  upgrade: { statusFilter: 'upgrade' },
  best: { statusFilter: 'best' },
  missing: { statusFilter: 'missing' },
  partial: { statusFilter: 'partial' },
  review: { statusFilter: 'review' },
}
const outcomeLabel: Record<string, string> = { failed: 'Failed', partial: 'Partial', cancelled: 'Cancelled' }
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1)
const needsAttention = (scan: ScanHistoryEntry) =>
  Boolean(scan.error) ||
  (scan.outcome !== undefined && scan.outcome !== 'success') ||
  Object.keys(scan.source_errors || {}).length > 0
/** A scan worth only one line: it finished cleanly and at most updated release details. */
const isQuiet = (scan: ScanHistoryEntry) =>
  !needsAttention(scan) && scan.changes.every(change => change.type === 'changed')
const triggerLabel = (scan: ScanHistoryEntry) =>
  scan.trigger === 'scheduled'
    ? 'Scheduled'
    : scan.trigger === 'import'
      ? 'Import check'
      : scan.trigger === 'sonarr+radarr'
        ? 'Sonarr + Radarr webhook'
        : scan.trigger === 'sonarr' || scan.trigger === 'radarr'
          ? scan.trigger.replace(/^./, letter => letter.toUpperCase()) + ' webhook'
          : 'Manual'
const durationText = (scan: ScanHistoryEntry) =>
  scan.duration_seconds !== undefined && scan.duration_seconds >= 0.1 ? scan.duration_seconds.toFixed(1) + 's' : null

/** The last scan seen here is a convenience: a browser that blocks storage simply summarizes the latest scan. */
function readSeen(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY)
  } catch {
    return null
  }
}
function saveSeen(id: string): void {
  try {
    localStorage.setItem(SEEN_KEY, id)
  } catch {
    // ignore storage errors
  }
}
/** Filters live after "?" in the page hash, so a filtered view survives a reload and can be bookmarked. */
function readHashFilters(): URLSearchParams {
  const [page, query = ''] = window.location.hash.slice(1).split('?')
  return new URLSearchParams(page === 'history' ? query : '')
}
interface HashFilters {
  query: string
  changeType: string
  source: string
  scanView: ScanView
}
function writeHashFilters({ query, changeType, source, scanView }: HashFilters): void {
  const params = new URLSearchParams()
  if (query.trim()) params.set('q', query.trim())
  if (changeType) params.set('type', changeType)
  if (source) params.set('source', source)
  if (scanView !== 'all') params.set('scans', scanView)
  const search = params.toString()
  const next = '#history' + (search ? '?' + search : '')
  // replaceState keeps filtering out of the back-button history and fires no hashchange.
  if (window.location.hash !== next) window.history.replaceState(window.history.state, '', next)
}

interface ScanEntry {
  scan: ScanHistoryEntry
  changes: ScanHistoryChange[]
}
/** A scan with its times worked out once for the page, so its card renders only when the scan itself changes. */
interface TimedEntry {
  entry: ScanEntry
  time: string
  age: string | null
  /** The full date and time, in the configured format. */
  stamp: string
}
const sameChanges = (left: ScanHistoryChange[], right: ScanHistoryChange[]) =>
  left === right || (left.length === right.length && left.every((change, index) => change === right[index]))
type CurrentResult = (change: ScanHistoryChange) => ResultItem | undefined
interface Library {
  /** The library results have loaded, so a missing title is really missing. */
  known: boolean
  currentResult: CurrentResult
  onOpenResult: (key: string) => void
}
/** The source a change belongs to, named as the library names its current result's source. */
const sourceName = (change: ScanHistoryChange, result: ResultItem | undefined) =>
  result ? sourceNameOf(result) : change.arr

function SeasonTag({ change }: { change: ScanHistoryChange }) {
  return change.season ? (
    <span title={`Season ${change.season}`}>
      <span aria-hidden="true">S{String(change.season).padStart(2, '0')}</span>
      <span className="sr-only">Season {change.season}</span>
    </span>
  ) : (
    <span>Movie</span>
  )
}

/** A change's title, linked to its current library result (resolved once by the row) when there is one. */
function TitleLink({
  change,
  result,
  onOpenResult,
  className,
}: {
  change: ScanHistoryChange
  result: ResultItem | undefined
  onOpenResult: (key: string) => void
  className?: string
}) {
  if (!result) return <span className={cx('wrap-anywhere text-ink', className)}>{change.title}</span>
  return (
    <button
      type="button"
      className={cx(
        'touch-target min-w-0 cursor-pointer text-left text-accent-bright wrap-anywhere underline-offset-2 hover:underline',
        className,
      )}
      title={'Open ' + change.title + ' in the library'}
      aria-describedby={OPEN_HINT_ID}
      onClick={() => onOpenResult(result.key)}
    >
      {change.title}
    </button>
  )
}

/** A status as `historyStatus` reads it: a season-status kind, or a string history does not know and shows bare. */
function StatusMark({ saved, label, strong }: { saved: string; label: string; strong: boolean }) {
  const kind = savedHistoryStatus(saved)
  const glyph = kind && STATUS_PRESENTATION[kind]
  return (
    <span className={cx('inline-flex items-center gap-1', strong && 'font-bold', strong ? glyph?.tone : 'text-muted')}>
      {glyph && <Icon name={glyph.icon} size={13} className={cx('shrink-0', !strong && glyph.tone)} />}
      {label}
    </span>
  )
}

function StatusLine({ change }: { change: ScanHistoryChange }) {
  const status = historyStatus(change)
  if (!status) return null
  if (!status.changed)
    return (
      <p className="m-0 flex flex-wrap items-center gap-x-1.5 text-xs text-muted">
        <StatusMark saved={status.to} label={status.toLabel} strong={false} />
        <span aria-hidden="true">·</span>
        <span>unchanged</span>
      </p>
    )
  return (
    <p className="m-0 flex flex-wrap items-center gap-x-1.5 text-[13px]">
      {status.from && status.fromLabel && (
        <>
          <span className="text-muted">{status.fromLabel}</span>
          <span className="text-muted-dim" aria-hidden="true">
            →
          </span>
          <span className="sr-only">to</span>
        </>
      )}
      <StatusMark saved={status.to} label={status.toLabel} strong />
    </p>
  )
}

/** A row's layout is skipped while it is off screen; it keeps its last measured height meanwhile. */
const offscreenRow = '[content-visibility:auto] [contain-intrinsic-size:auto_4rem]'

const ChangeRow = memo(function ChangeRow({ change, library }: { change: ScanHistoryChange; library: Library }) {
  const current = library.currentResult(change)
  const result = change.type === 'removed' ? undefined : current
  const details = useMemo(() => historyDetails(change), [change])
  return (
    <li
      data-history-row=""
      className={cx(
        'grid min-w-0 gap-x-6 gap-y-1.5 border-t border-line/70 px-4 py-3 first:border-t-0 lg:grid-cols-[minmax(12rem,18rem)_minmax(0,1fr)]',
        offscreenRow,
      )}
    >
      <div className="min-w-0">
        <TitleLink
          change={change}
          result={result}
          onOpenResult={library.onOpenResult}
          className="block py-0.5 text-sm font-semibold"
        />
        <p className="m-0 flex flex-wrap gap-x-1.5 text-[13px] text-muted">
          <SeasonTag change={change} />
          <span aria-hidden="true">·</span>
          <span>{sourceName(change, current)}</span>
          {library.known && !result && change.type !== 'removed' && (
            <>
              <span aria-hidden="true">·</span>
              <span>No longer in the library</span>
            </>
          )}
        </p>
      </div>
      <div className="min-w-0 space-y-1 lg:pt-0.5">
        <StatusLine change={change} />
        {details.length > 0 && (
          <ul className="m-0 min-w-0 list-none space-y-0.5 p-0">
            {details.map((detail, index) => (
              <li key={index}>
                <ReleaseChangeLine detail={detail} quiet />
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  )
})

/** A folded run of library additions or removals; its titles mount only once it is opened. */
const ChangeGroupRow = memo(function ChangeGroupRow({
  row,
  library,
}: {
  row: Extract<HistoryRow, { kind: 'group' }>
  library: Library
}) {
  return (
    <li data-history-row="" className={cx('border-t border-line/70 px-4 first:border-t-0', offscreenRow)}>
      <LazyDetails
        className="group"
        summary={
          <summary className="touch-target flex w-fit cursor-pointer list-none items-center gap-1.5 py-2 text-[13px] hover:underline [&::-webkit-details-marker]:hidden">
            <Icon name="chevron-right" size={14} className="shrink-0 text-muted group-open:rotate-90" />
            <strong className="font-bold text-ink">
              {pluralize(row.changes.length, 'title')} {row.type === 'new' ? 'added to' : 'removed from'} your library
            </strong>
          </summary>
        }
      >
        <ul className="m-0 mb-3 grid list-none gap-x-5 gap-y-0.5 p-0 pl-5 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
          {row.changes.map((change, index) => (
            <li key={change.key + ':' + index} className="flex min-w-0 flex-wrap items-center gap-x-1.5">
              <TitleLink
                change={change}
                result={change.type === 'removed' ? undefined : library.currentResult(change)}
                onOpenResult={library.onOpenResult}
                className="font-semibold"
              />
              <span className="text-muted">
                <SeasonTag change={change} />
              </span>
            </li>
          ))}
        </ul>
      </LazyDetails>
    </li>
  )
})

interface ChangeListProps {
  id: string
  entry: ScanEntry
  rows: HistoryRow[]
  limit: number
  narrowed: boolean
  onMore: () => void
  library: Library
}

/** An expanded scan: its changes in sections by type, each introduced by a heading the summary counts jump to. */
function ChangeList({ id, entry, rows, limit, narrowed, onMore, library }: ChangeListProps) {
  const counts = useMemo(
    () => new Map(summarizeChanges(entry.changes).map(item => [item.type, item.count])),
    [entry.changes],
  )
  const sections = useMemo(() => sectionRows(rows.slice(0, limit)), [rows, limit])
  const remaining = rows.length - limit
  return (
    <div id={id} className="border-t border-line">
      {narrowed && (
        <p className="m-0 border-b border-line px-4 py-2 text-xs text-muted">
          Showing {entry.changes.length.toLocaleString()} of {entry.scan.changes.length.toLocaleString()} changes that
          match your filters.
        </p>
      )}
      {sections.map(section => (
        <section key={section.type} aria-labelledby={`${id}-${section.type}`}>
          <h4
            id={`${id}-${section.type}`}
            tabIndex={-1}
            className="m-0 flex scroll-mt-24 items-center gap-2.5 px-4 pt-3 pb-1 text-xs font-bold text-muted outline-none after:h-px after:flex-1 after:bg-line focus-visible:text-ink"
          >
            {changeTypeLabel[section.type] || section.type}
            <span className="font-semibold tabular-nums text-muted-dim">{counts.get(section.type) ?? 0}</span>
          </h4>
          <ul className="m-0 list-none p-0">
            {section.rows.map((row, index) =>
              row.kind === 'group' ? (
                <ChangeGroupRow key={'group:' + row.type} row={row} library={library} />
              ) : (
                <ChangeRow key={row.change.key + ':' + index} change={row.change} library={library} />
              ),
            )}
          </ul>
        </section>
      ))}
      {remaining > 0 && (
        <div className="border-t border-line px-4 py-2">
          <button
            type="button"
            className="touch-target cursor-pointer text-[13px] font-bold text-accent-bright hover:underline"
            onClick={onMore}
          >
            {remaining <= ROW_PAGE
              ? `Show ${pluralize(remaining, 'more change')}`
              : `Show ${ROW_PAGE} more · ${remaining.toLocaleString()} remaining`}
          </button>
        </div>
      )}
    </div>
  )
}

interface ScanProblemProps {
  scan: ScanHistoryEntry
  outcome: string | null
  latest: boolean
  scanDisabled: boolean
  onScan: () => void
  onOpenLog: () => void
}

/** Says what a failed, cancelled or partial scan means for the library, and what to do next. */
function ScanProblem({ scan, outcome, latest, scanDisabled, onScan, onOpenLog }: ScanProblemProps) {
  const sourceErrors = Object.entries(scan.source_errors || {})
  const cancelled = outcome === 'cancelled'
  if (!scan.error && !sourceErrors.length && !outcome) return null
  const reported = (message: string) => (
    <p className="m-0 text-xs text-pretty text-muted wrap-anywhere">Reported error: {message}</p>
  )
  return (
    <div className="space-y-2 px-4 pb-3.5 pl-12">
      {outcome === 'failed' && (
        <div className="space-y-0.5">
          <p className="m-0 text-[13px] text-pretty text-ink">
            This scan stopped before it finished. Your library results are unchanged from the previous scan.
          </p>
          {scan.error && reported(scan.error)}
        </div>
      )}
      {cancelled && (
        <div className="space-y-0.5">
          <p className="m-0 text-[13px] text-pretty text-muted">
            This scan was cancelled before it finished. Your library results are unchanged.
          </p>
          {scan.error && scan.error !== 'Cancelled by user' && reported(scan.error)}
        </div>
      )}
      {!outcome && scan.error && reported(scan.error)}
      {sourceErrors.map(([source, message]) => (
        <div key={source} className="space-y-0.5">
          <p className="m-0 text-[13px] text-pretty text-ink">
            <strong className="font-bold text-warn">{source}</strong> could not be reached, so its titles kept their
            previous results and were not checked in this scan.
          </p>
          {reported(message)}
        </div>
      ))}
      {((latest && outcome !== null) || !cancelled) && (
        <div className="flex flex-wrap gap-2 pt-1">
          {latest && (
            <button
              type="button"
              className={cx(buttonBase, 'border-line bg-panel-raised px-3 py-1.5 text-[13px] text-ink')}
              onClick={onScan}
              disabled={scanDisabled}
            >
              <Icon name="refresh" size={15} />
              Scan again
            </button>
          )}
          {!cancelled && (
            <button
              type="button"
              className={cx(buttonBase, 'border-line bg-transparent px-3 py-1.5 text-[13px] text-ink')}
              onClick={onOpenLog}
            >
              <Icon name="logs" size={15} />
              Open server log
            </button>
          )}
        </div>
      )}
    </div>
  )
}

interface CardProps {
  entry: ScanEntry
  /** The scan's time of day, its age today, and its full date and time, worked out by the page. */
  time: string
  age: string | null
  stamp: string
  latest: boolean
  open: boolean
  limit: number
  narrowed: boolean
  onToggle: (scanId: string, open: boolean) => void
  /** Shows at least this many of the scan's rows. */
  onShowRows: (scanId: string, limit: number) => void
  library: Library
  scanDisabled: boolean
  onScan: () => void
  onOpenLog: () => void
}

/** A scan's card. It renders again only when its own props change, not when the search or another scan does. */
const ScanCard = memo(function ScanCard({
  entry,
  time,
  age,
  stamp,
  latest,
  open,
  limit,
  narrowed,
  onToggle,
  onShowRows,
  library,
  scanDisabled,
  onScan,
  onOpenLog,
}: CardProps) {
  const { scan, changes } = entry
  const id = 'scan-' + useId().replace(/:/g, '')
  const outcome = scan.outcome && scan.outcome !== 'success' ? scan.outcome : null
  const interrupted = outcome === 'failed' || outcome === 'cancelled'
  const expandable = !interrupted && changes.length > 0
  const tone =
    outcome === 'failed'
      ? 'text-bad'
      : outcome === 'partial'
        ? 'text-warn'
        : outcome === 'cancelled'
          ? 'text-muted'
          : 'text-accent-bright'
  const summary = useMemo(() => summarizeChanges(scan.changes), [scan.changes])
  const meta = [age, triggerLabel(scan), durationText(scan)].filter(Boolean).join(' · ')
  const rows = useMemo(() => (open && expandable ? groupChanges(changes) : []), [open, expandable, changes])
  const [jumpTo, setJumpTo] = useState<string | null>(null)
  useEffect(() => {
    if (!jumpTo || !open) return
    const heading = document.getElementById(`${id}-body-${jumpTo}`)
    if (heading) {
      heading.scrollIntoView({ block: 'start', behavior: 'smooth' })
      heading.focus({ preventScroll: true })
      setJumpTo(null)
      return
    }
    // The section is past the rows shown: show the rows before it and one page of it.
    const next = summaryJumpLimit(rows, jumpTo, limit)
    if (next > limit) onShowRows(scan.id, next)
    else setJumpTo(null)
  }, [jumpTo, open, rows, limit, id, scan.id, onShowRows])
  const jump = (type: string) => {
    if (!open) onToggle(scan.id, true)
    setJumpTo(type)
  }
  return (
    <article
      aria-labelledby={`${id}-title`}
      data-history-scan={scan.id}
      className="overflow-hidden rounded-2xl border border-line bg-panel"
    >
      <header className={cx('relative flex items-start gap-3 px-4 py-3.5', expandable && 'hover:bg-panel-raised')}>
        {outcome && <Icon name={outcome === 'cancelled' ? 'ban' : 'alert'} className={cx('mt-0.5 shrink-0', tone)} />}
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-sm">
            {expandable ? (
              <button
                type="button"
                id={`${id}-title`}
                aria-expanded={open}
                aria-controls={`${id}-body`}
                aria-describedby={`${id}-meta`}
                className="flex cursor-pointer flex-wrap items-baseline gap-x-2 text-left after:absolute after:inset-0 after:content-['']"
                onClick={() => onToggle(scan.id, !open)}
              >
                <ScanTitle scan={scan} time={time} stamp={stamp} latest={latest} outcome={outcome} tone={tone} />
              </button>
            ) : (
              <span id={`${id}-title`} className="flex flex-wrap items-baseline gap-x-2">
                <ScanTitle scan={scan} time={time} stamp={stamp} latest={latest} outcome={outcome} tone={tone} />
              </span>
            )}
          </h3>
          <p id={`${id}-meta`} className="m-0 mt-0.5 text-[13px] text-muted">
            {meta}
          </p>
          {summary.length > 0 ? (
            <p className="relative z-10 m-0 mt-1 flex w-fit flex-wrap gap-x-5 text-[13px] max-[600px]:gap-x-3">
              {summary.map(item =>
                expandable ? (
                  <button
                    key={item.type}
                    type="button"
                    className="touch-target -mx-1 inline-flex cursor-pointer items-center gap-1 rounded-md px-1 underline-offset-2 hover:underline"
                    onClick={() => jump(item.type)}
                  >
                    <strong className={cx('font-extrabold tabular-nums', summaryTone[item.type])}>
                      {item.count.toLocaleString()}
                    </strong>
                    <span className="text-muted">{item.label}</span>
                  </button>
                ) : (
                  <span key={item.type}>
                    <strong className={cx('font-extrabold tabular-nums', summaryTone[item.type])}>
                      {item.count.toLocaleString()}
                    </strong>{' '}
                    <span className="text-muted">{item.label}</span>
                  </span>
                ),
              )}
            </p>
          ) : (
            !interrupted && <p className="m-0 mt-1 text-[13px] text-muted">No changes from the previous scan.</p>
          )}
        </div>
        {expandable && (
          <Icon
            name="chevron-down"
            size={18}
            className={cx(
              'pointer-events-none mt-0.5 shrink-0 text-muted transition-transform duration-150',
              open && 'rotate-180',
            )}
          />
        )}
      </header>
      <ScanProblem
        scan={scan}
        outcome={outcome}
        latest={latest}
        scanDisabled={scanDisabled}
        onScan={onScan}
        onOpenLog={onOpenLog}
      />
      {open && expandable && (
        <ChangeList
          id={`${id}-body`}
          entry={entry}
          rows={rows}
          limit={limit}
          narrowed={narrowed}
          onMore={() => onShowRows(scan.id, limit + ROW_PAGE)}
          library={library}
        />
      )}
    </article>
  )
})

function ScanTitle({
  scan,
  time,
  stamp,
  latest,
  outcome,
  tone,
}: {
  scan: ScanHistoryEntry
  time: string
  stamp: string
  latest: boolean
  outcome: string | null
  tone: string
}) {
  return (
    <>
      <time className="font-extrabold tabular-nums text-ink" title={stamp} dateTime={scan.run_at.replace(' ', 'T')}>
        {time}
      </time>
      {latest && <span className="text-xs font-bold text-accent-bright">Latest scan</span>}
      {outcome && <span className={cx('text-xs font-bold', tone)}>{outcomeLabel[outcome]}</span>}
    </>
  )
}

/** A clean scan that at most updated release details, as one line; a run of them shares one frame. */
const QuietScan = memo(function QuietScan({
  entry,
  time,
  age,
  stamp,
  open,
  limit,
  narrowed,
  onToggle,
  onShowRows,
  library,
}: Pick<
  CardProps,
  'entry' | 'time' | 'age' | 'stamp' | 'open' | 'limit' | 'narrowed' | 'onToggle' | 'onShowRows' | 'library'
>) {
  const { scan, changes } = entry
  const id = 'scan-' + useId().replace(/:/g, '')
  const expandable = changes.length > 0
  const rows = useMemo(() => (open && expandable ? groupChanges(changes) : []), [open, expandable, changes])
  const meta = [age, triggerLabel(scan), durationText(scan)].filter(Boolean).join(' · ')
  const outcomeText = scan.changes.length ? `${pluralize(scan.changes.length, 'title')} updated` : 'No changes'
  const line = (
    <>
      <time className="font-bold tabular-nums text-ink" title={stamp} dateTime={scan.run_at.replace(' ', 'T')}>
        {time}
      </time>
      <span className="min-w-0 flex-1 truncate text-muted">{meta}</span>
      <span className={cx('shrink-0', expandable ? 'text-ink' : 'text-muted')}>{outcomeText}</span>
    </>
  )
  const frame = 'flex w-full items-center gap-3 px-4 py-2.5 text-left text-[13px]'
  return (
    <li>
      <article aria-labelledby={`${id}-title`} data-history-scan={scan.id}>
        <h3 className="m-0 text-[13px] font-normal">
          {expandable ? (
            <button
              type="button"
              id={`${id}-title`}
              aria-expanded={open}
              aria-controls={`${id}-body`}
              className={cx(frame, 'touch-target cursor-pointer hover:bg-panel-raised')}
              onClick={() => onToggle(scan.id, !open)}
            >
              {line}
              <Icon
                name="chevron-down"
                size={16}
                className={cx('shrink-0 text-muted transition-transform duration-150', open && 'rotate-180')}
              />
            </button>
          ) : (
            <span id={`${id}-title`} className={frame}>
              {line}
              <span className="w-4 shrink-0" aria-hidden="true" />
            </span>
          )}
        </h3>
        {open && expandable && (
          <ChangeList
            id={`${id}-body`}
            entry={entry}
            rows={rows}
            limit={limit}
            narrowed={narrowed}
            onMore={() => onShowRows(scan.id, limit + ROW_PAGE)}
            library={library}
          />
        )}
      </article>
    </li>
  )
})

interface VisitSummaryProps {
  scans: ScanHistoryEntry[]
  seenId: string | null
  library: Library
  results: ResultItem[]
  onShowType: (type: string) => void
  onShowAttention: () => void
  onOpenLibrary: (filter: LibraryFilterRequest) => void
}

/** The page's answer first: what needs doing since the reader last looked, before the scan-by-scan log. */
const VisitSummary = memo(function VisitSummary({
  scans,
  seenId,
  library,
  results,
  onShowType,
  onShowAttention,
  onOpenLibrary,
}: VisitSummaryProps) {
  // Once the library has loaded, the digest keeps only what is still true of it.
  const currentResult = library.known ? library.currentResult : undefined
  const digest = useMemo(() => visitDigest(scans, seenId, currentResult), [scans, seenId, currentResult])
  const upgradeCount = useMemo(() => upgradeSeasonCount(results), [results])
  if (!digest) return null
  const { upgrades, resolved } = digest
  const failed = digest.attention.filter(scan => scan.outcome === 'failed').length
  const incomplete = digest.attention.length - failed
  const newest = digest.scans[0]
  const oldest = digest.scans[digest.scans.length - 1]
  const when = (scan: ScanHistoryEntry) => {
    const times = scanTimes(scan.run_at)
    return times.dayLabel === 'Today' ? times.time : `${times.dayLabel} ${times.time}`
  }
  const scope =
    digest.scope === 'latest'
      ? `${when(newest)} · ${triggerLabel(newest)}`
      : `${pluralize(digest.scans.length, 'scan')} · ${digest.scans.length > 1 ? `${when(oldest)} to ${when(newest)}` : when(newest)}`
  const titles = (changes: ScanHistoryChange[], type: string) => {
    const shown = changes.slice(0, 4)
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
        {shown.map((change, index) => (
          <span key={change.key + ':' + change.season} className="inline-flex min-w-0 items-center gap-1">
            <TitleLink
              change={change}
              result={change.type === 'removed' ? undefined : library.currentResult(change)}
              onOpenResult={library.onOpenResult}
              className="font-semibold"
            />
            <span className="text-muted">
              <SeasonTag change={change} />
              {index < shown.length - 1 || changes.length > shown.length ? ',' : ''}
            </span>
          </span>
        ))}
        {changes.length > shown.length && (
          <button
            type="button"
            className="touch-target cursor-pointer font-semibold text-accent-bright underline-offset-2 hover:underline"
            onClick={() => onShowType(type)}
          >
            and {(changes.length - shown.length).toLocaleString()} more
          </button>
        )}
      </span>
    )
  }
  const calm = !upgrades.length && !resolved.length && !digest.attention.length
  return (
    <section
      aria-labelledby="history-digest-title"
      className="mb-6 rounded-2xl border border-line-strong bg-canvas-soft px-5 py-4 max-[600px]:px-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <h2 id="history-digest-title" className="m-0 text-base font-extrabold">
          {digest.scope === 'latest' ? 'In the latest scan' : 'Since your last visit'}
        </h2>
        <p className="m-0 text-[13px] text-muted">{scope}</p>
      </div>
      <ul className="m-0 mt-3 list-none space-y-2.5 p-0 text-[13px]">
        {upgrades.length > 0 && (
          <li className="flex items-start gap-2.5">
            <Icon name="arrow-up" size={16} className="mt-0.5 shrink-0 text-accent-bright" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1">
                <strong className="font-bold text-ink">
                  {pluralize(upgrades.length, 'title')} now {upgrades.length === 1 ? 'has' : 'have'} an upgrade
                  available
                </strong>
                {upgradeCount > 0 && (
                  <button
                    type="button"
                    className="touch-target cursor-pointer font-semibold text-accent-bright underline-offset-2 hover:underline"
                    onClick={() => onOpenLibrary(totalFilters.upgrade)}
                  >
                    Review upgrades in the library
                  </button>
                )}
              </p>
              {titles(upgrades, 'upgrade')}
            </div>
          </li>
        )}
        {resolved.length > 0 && (
          <li className="flex items-start gap-2.5">
            <Icon name="check" size={16} className="mt-0.5 shrink-0 text-good" />
            <div className="min-w-0 flex-1 space-y-1">
              <strong className="block font-bold text-ink">
                {pluralize(resolved.length, 'title')} now {resolved.length === 1 ? 'has' : 'have'} the best release
              </strong>
              {titles(resolved, 'resolved')}
            </div>
          </li>
        )}
        {digest.attention.length > 0 && (
          <li className="flex items-start gap-2.5">
            <Icon name="alert" size={16} className={cx('mt-0.5 shrink-0', failed ? 'text-bad' : 'text-warn')} />
            <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1">
              <strong className="font-bold text-ink">
                {[
                  failed ? `${pluralize(failed, 'scan')} failed` : '',
                  incomplete ? `${pluralize(incomplete, 'scan')} could not check every source` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </strong>
              <button
                type="button"
                className="touch-target cursor-pointer font-semibold text-accent-bright underline-offset-2 hover:underline"
                onClick={onShowAttention}
              >
                Show {digest.attention.length === 1 ? 'it' : 'them'}
              </button>
            </p>
          </li>
        )}
        {calm && (
          <li className="flex items-start gap-2.5 text-muted">
            <Icon name="check" size={16} className="mt-0.5 shrink-0 text-muted" />
            <span>Nothing new needs your attention.</span>
          </li>
        )}
      </ul>
      {digest.other.length > 0 && (
        <p className="m-0 mt-3 text-[13px] text-muted">
          Also {digest.other.map(item => `${item.count.toLocaleString()} ${item.label}`).join(' · ')}
        </p>
      )}
    </section>
  )
})

type Block = ({ kind: 'card' } & TimedEntry) | { kind: 'quiet'; entries: TimedEntry[] }

function HistoryTab({
  active,
  results,
  resultsLoading,
  resultsError,
  lastRun,
  scanRunning,
  scanDisabled,
  onScan,
  onOpenResult,
  onOpenLibrary,
  onOpenLog,
}: Props) {
  const initialFilters = useMemo(readHashFilters, [])
  const [scans, setScans] = useState<ScanHistoryEntry[]>([])
  const [loading, setLoading] = useState(true)
  /** The history has been read once, so a later read refreshes what is shown instead of replacing a placeholder. */
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const [query, setQuery] = useState(() => initialFilters.get('q') || '')
  const [changeType, setChangeType] = useState(() => {
    const type = initialFilters.get('type') || ''
    return type in changeTypeLabel ? type : ''
  })
  const [source, setSource] = useState(() => initialFilters.get('source') || '')
  const [scanView, setScanView] = useState<ScanView>(() => {
    const view = initialFilters.get('scans') as ScanView
    return SCAN_VIEWS.includes(view) ? view : 'all'
  })
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [opened, setOpened] = useState<Record<string, boolean>>({})
  const [rowLimits, setRowLimits] = useState<Record<string, number>>({})
  const [scanLimit, setScanLimit] = useState(SCAN_PAGE)
  const [seenId] = useState(readSeen)
  const request = useRef(0)
  // What the shown history was read after: the last finished scan the status reported then (undefined until a read
  // succeeds), and whether a scan has been seen running since. A scan that failed or was cancelled is recorded in the
  // history without a new finish time, so the running flag catches those.
  const readAfterRun = useRef<string | null | undefined>(undefined)
  const scanSinceRead = useRef(false)
  const scanNow = useRef({ lastRun, scanRunning })
  useEffect(() => {
    scanNow.current = { lastRun, scanRunning }
    if (scanRunning) scanSinceRead.current = true
    // The status arrives after the page opens; a history read before it already covers the scans it reports.
    if (readAfterRun.current === null && !scanSinceRead.current) readAfterRun.current = lastRun
  }, [lastRun, scanRunning])
  const load = useCallback(async () => {
    const current = ++request.current
    const scan = scanNow.current
    setLoading(true)
    setAnnouncement('')
    try {
      const response = await api.getScanHistory()
      if (current === request.current) {
        setScans(response.scans || [])
        setError('')
        // The first load is announced by the page itself; a refresh changes nothing visible but the list.
        if (readAfterRun.current !== undefined) setAnnouncement('Scan history updated')
        readAfterRun.current = scan.lastRun
        scanSinceRead.current = scan.scanRunning
        setLoaded(true)
      }
    } catch (caught) {
      if (current === request.current)
        setError(caught instanceof Error ? caught.message : 'Could not load scan history')
    } finally {
      if (current === request.current) setLoading(false)
    }
  }, [])
  // Opening the page shows what was read before at once, and reads the history again only when it has not been read
  // yet or a scan has finished since; while the page is open, a scan finishing reads it again too.
  useEffect(() => {
    if (!active) return
    const readRun = readAfterRun.current
    const stale =
      readRun === undefined || (!scanRunning && (scanSinceRead.current || (readRun !== null && lastRun !== readRun)))
    if (stale) void load()
  }, [active, lastRun, scanRunning, load])
  useEffect(
    () => () => {
      request.current += 1
    },
    [],
  )
  useEffect(() => setScanLimit(SCAN_PAGE), [query, changeType, source, scanView])
  useEffect(() => {
    if (active && scans[0]) saveSeen(scans[0].id)
  }, [active, scans])
  // Filters reach the address at once; typed search reaches it once typing pauses.
  const writtenFilters = useRef<HashFilters | null>(null)
  useEffect(() => {
    if (!active) {
      writtenFilters.current = null
      return
    }
    const filters = { query, changeType, source, scanView }
    const previous = writtenFilters.current
    const write = () => {
      writtenFilters.current = filters
      writeHashFilters(filters)
    }
    const onlySearchChanged =
      previous?.changeType === changeType && previous.source === source && previous.scanView === scanView
    if (!onlySearchChanged) {
      write()
      return
    }
    const timer = window.setTimeout(write, SEARCH_ADDRESS_DELAY_MS)
    // Leaving the page mid-pause still keeps what was typed for the reload or the restored tab.
    window.addEventListener('pagehide', write)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', write)
    }
  }, [active, query, changeType, source, scanView])

  // Until the results load, no title can be said to be missing from the library.
  const libraryKnown = !resultsLoading && (results.length > 0 || !resultsError)
  const currentResult = useMemo(() => currentResultLookup(results), [results])
  const library = useMemo<Library>(
    () => ({ known: libraryKnown, currentResult, onOpenResult }),
    [currentResult, libraryKnown, onOpenResult],
  )

  // The search box echoes each keystroke at once; the scans follow the search when the browser has time for them.
  const filterQuery = useDeferredValue(query)
  const matchesQuery = useMemo(() => historyQueryMatcher(filterQuery), [filterQuery])
  const changeFilterActive = Boolean(matchesQuery || changeType || source)
  const filterActive = Boolean(query.trim() || changeType || source) || scanView !== 'all'
  const sources = useMemo(
    () =>
      [
        ...new Set(
          scans.flatMap(scan => scan.changes.map(change => sourceName(change, currentResult(change)))).filter(Boolean),
        ),
      ].sort((left, right) => left.localeCompare(right)),
    [scans, currentResult],
  )
  // A scan whose matching changes are the same as before keeps its entry, so its card does not render again.
  const previousEntries = useRef(new Map<string, ScanEntry>())
  const filtered = useMemo<ScanEntry[]>(() => {
    const previous = previousEntries.current
    const entries = new Map<string, ScanEntry>()
    const matches = (change: ScanHistoryChange) =>
      (!matchesQuery || matchesQuery(change)) &&
      (!changeType || change.type === changeType) &&
      (!source || sourceName(change, currentResult(change)) === source)
    const shown = scans.flatMap(scan => {
      const changes = changeFilterActive ? scan.changes.filter(matches) : scan.changes
      if (changeFilterActive && !changes.length) return []
      if (scanView === 'changes' && !scan.changes.length) return []
      if (scanView === 'attention' && !needsAttention(scan)) return []
      const earlier = previous.get(scan.id)
      const entry = earlier?.scan === scan && sameChanges(earlier.changes, changes) ? earlier : { scan, changes }
      entries.set(scan.id, entry)
      return [entry]
    })
    previousEntries.current = entries
    return shown
  }, [scans, matchesQuery, changeType, source, scanView, changeFilterActive, currentResult])
  const visible = useMemo(() => filtered.slice(0, scanLimit), [filtered, scanLimit])
  const latestId = scans[0]?.id
  const days = useMemo(() => {
    const now = new Date()
    const groups: Array<{ key: string; label: string; blocks: Block[] }> = []
    for (const entry of visible) {
      const times = scanTimes(entry.scan.run_at, now)
      const timed: TimedEntry = { entry, time: times.time, age: times.age, stamp: displayDateTime(entry.scan.run_at) }
      let group = groups[groups.length - 1]
      if (!group || group.key !== times.dayKey) {
        group = { key: times.dayKey, label: times.dayLabel, blocks: [] }
        groups.push(group)
      }
      const quiet = !changeFilterActive && entry.scan.id !== latestId && isQuiet(entry.scan)
      const last = group.blocks[group.blocks.length - 1]
      if (!quiet) group.blocks.push({ kind: 'card', ...timed })
      else if (last?.kind === 'quiet') last.entries.push(timed)
      else group.blocks.push({ kind: 'quiet', entries: [timed] })
    }
    return groups
  }, [visible, changeFilterActive, latestId])
  const totals = useMemo(() => {
    const last = scans.find(
      scan =>
        scan.outcome !== 'failed' &&
        scan.outcome !== 'cancelled' &&
        Object.values(scan.counts || {}).some(count => count > 0),
    )
    if (!last) return []
    return scanStatusTotals(last.counts).map(total => ({ ...total, label: lowerFirst(total.label) }))
  }, [scans])
  const resetFilters = useCallback(() => {
    setQuery('')
    setChangeType('')
    setSource('')
    setScanView('all')
  }, [])
  const showType = useCallback(
    (type: string) => {
      resetFilters()
      setChangeType(type)
    },
    [resetFilters],
  )
  const showAttention = useCallback(() => {
    resetFilters()
    setScanView('attention')
  }, [resetFilters])
  const defaultOpenId = scans.find(
    scan => scan.changes.length > 0 && scan.outcome !== 'failed' && scan.outcome !== 'cancelled',
  )?.id
  const isOpen = (id: string) => opened[id] ?? (changeFilterActive || id === defaultOpenId)
  const expandableIds = visible
    .filter(entry => entry.changes.length > 0 && entry.scan.outcome !== 'failed' && entry.scan.outcome !== 'cancelled')
    .map(entry => entry.scan.id)
  const allOpen = expandableIds.length > 0 && expandableIds.every(isOpen)
  const setAllOpen = (open: boolean) =>
    setOpened(current => ({ ...current, ...Object.fromEntries(expandableIds.map(id => [id, open])) }))
  const toggleScan = useCallback(
    (id: string, open: boolean) => setOpened(current => (current[id] === open ? current : { ...current, [id]: open })),
    [],
  )
  const showRows = useCallback(
    (id: string, limit: number) =>
      setRowLimits(current => (limit <= (current[id] ?? ROW_PAGE) ? current : { ...current, [id]: limit })),
    [],
  )
  const activeFilterCount = [changeType, source, scanView !== 'all' ? scanView : ''].filter(Boolean).length
  const remainingScans = filtered.length - visible.length

  return (
    <section>
      <header className="app-page-header mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="m-0 text-3xl font-extrabold tracking-tight max-[600px]:text-2xl">Scan history</h1>
          <p className="mt-2 mb-0 text-sm text-pretty text-muted">
            See what changed and open a title to review its current releases.
          </p>
          {totals.length > 0 && (
            <p className="mt-1 mb-0 flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted">
              <span>As of the last completed scan:</span>
              {totals.map((total, index) => (
                <span key={total.kind} className="inline-flex items-center gap-x-1.5">
                  {totalFilters[total.kind] ? (
                    <button
                      type="button"
                      className="touch-target cursor-pointer text-ink underline decoration-line-strong underline-offset-2 hover:text-accent-bright hover:decoration-current"
                      aria-label={`${total.count.toLocaleString()} ${total.label}, show in the library`}
                      onClick={() => onOpenLibrary(totalFilters[total.kind])}
                    >
                      {total.count.toLocaleString()} {total.label}
                    </button>
                  ) : (
                    <span>
                      {total.count.toLocaleString()} {total.label}
                    </span>
                  )}
                  {index < totals.length - 1 && <span aria-hidden="true">·</span>}
                </span>
              ))}
            </p>
          )}
        </div>
        <button
          type="button"
          className={cx(buttonBase, 'border-line bg-panel text-ink')}
          onClick={() => void load()}
          disabled={loading}
        >
          <Icon name="refresh" size={16} />
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </header>
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
      <span id={OPEN_HINT_ID} hidden>
        Opens in the library
      </span>
      {loaded && !error && !filterActive && (
        <VisitSummary
          scans={scans}
          seenId={seenId}
          library={library}
          results={results}
          onShowType={showType}
          onShowAttention={showAttention}
          onOpenLibrary={onOpenLibrary}
        />
      )}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="relative min-w-0 basis-48 flex-1">
          <span className="sr-only">Search history by title or season</span>
          <input
            className={cx(control, 'w-full')}
            type="search"
            placeholder="Search titles or season (S02)"
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </label>
        <button
          type="button"
          className={cx(buttonBase, 'border-line bg-panel text-ink min-[601px]:hidden')}
          aria-expanded={filtersOpen}
          aria-controls="history-filters"
          onClick={() => setFiltersOpen(open => !open)}
        >
          <Icon name="filter" size={16} />
          Filters
          {activeFilterCount > 0 && (
            <span className="rounded-full bg-accent/20 px-1.5 text-xs font-bold tabular-nums text-ink">
              {activeFilterCount}
            </span>
          )}
        </button>
        <div
          id="history-filters"
          className={cx(
            'w-full flex-wrap items-center gap-3 [&>select]:min-w-0 [&>select]:flex-1 min-[601px]:flex min-[601px]:w-auto min-[601px]:[&>select]:flex-none',
            filtersOpen ? 'flex' : 'hidden',
          )}
        >
          <select
            aria-label="Change type"
            className={cx(control, 'max-w-full cursor-pointer')}
            value={changeType}
            onChange={event => setChangeType(event.target.value)}
          >
            <option value="">All changes</option>
            {Object.entries(changeTypeLabel).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {sources.length > 1 && (
            <select
              aria-label="Source"
              className={cx(control, 'max-w-full cursor-pointer')}
              value={source}
              onChange={event => setSource(event.target.value)}
            >
              <option value="">All sources</option>
              {sources.map(name => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
          <select
            aria-label="Scans shown"
            className={cx(control, 'max-w-full cursor-pointer')}
            value={scanView}
            onChange={event => setScanView(event.target.value as ScanView)}
          >
            <option value="all">All scans</option>
            <option value="changes">Scans with changes</option>
            <option value="attention">Failed or incomplete</option>
          </select>
        </div>
        {(filterActive || expandableIds.length > 1) && (
          <div className="flex flex-wrap items-center gap-1">
            {filterActive && (
              <button
                type="button"
                className="touch-target cursor-pointer rounded-control px-2 text-sm font-semibold text-accent-bright hover:underline"
                onClick={resetFilters}
              >
                Reset filters
              </button>
            )}
            {expandableIds.length > 1 && (
              <button
                type="button"
                className="touch-target cursor-pointer rounded-control px-2 text-sm font-semibold text-muted hover:text-ink hover:underline"
                onClick={() => setAllOpen(!allOpen)}
              >
                {allOpen ? 'Collapse all' : 'Expand all'}
              </button>
            )}
          </div>
        )}
      </div>
      {error && (
        <div
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-bad/30 bg-bad/8 px-4 py-3 text-sm text-bad"
          role="alert"
        >
          <span>{error}</span>
          <button
            type="button"
            className="touch-target cursor-pointer font-bold underline"
            onClick={() => void load()}
            disabled={loading}
          >
            Try again
          </button>
        </div>
      )}
      {!loaded && !error && (
        <div role="status" aria-label="Loading scan history" className="space-y-3">
          {[0, 1, 2].map(index => (
            <div key={index} className="skeleton h-[78px] rounded-2xl border border-line" />
          ))}
        </div>
      )}
      {loaded && !error && !filtered.length && (
        <div className="rounded-xl border border-dashed border-line p-10 text-center text-sm text-muted">
          {scans.length ? (
            <>
              No scans match these filters.{' '}
              <button
                type="button"
                className="touch-target cursor-pointer font-bold text-accent-bright hover:underline"
                onClick={resetFilters}
              >
                Reset filters
              </button>
            </>
          ) : (
            <div className="flex flex-col items-center gap-3">
              <p className="m-0 text-pretty">
                No scans yet. Each scan records what changed in your library and on SeaDex.
              </p>
              <button
                type="button"
                className={cx(buttonBase, 'border-line bg-panel text-ink')}
                onClick={onScan}
                disabled={scanDisabled}
              >
                <Icon name="refresh" size={16} />
                Scan now
              </button>
            </div>
          )}
        </div>
      )}
      <div className="space-y-6">
        {days.map(day => (
          <section key={day.key} aria-label={day.label}>
            <h2 className="mt-0 mb-2 px-1 text-[13px] font-bold text-muted">{day.label}</h2>
            <div className="space-y-3">
              {day.blocks.map(block =>
                block.kind === 'card' ? (
                  <ScanCard
                    key={block.entry.scan.id}
                    entry={block.entry}
                    time={block.time}
                    age={block.age}
                    stamp={block.stamp}
                    latest={block.entry.scan.id === latestId}
                    narrowed={changeFilterActive}
                    open={isOpen(block.entry.scan.id)}
                    limit={rowLimits[block.entry.scan.id] ?? ROW_PAGE}
                    onToggle={toggleScan}
                    onShowRows={showRows}
                    library={library}
                    scanDisabled={scanDisabled}
                    onScan={onScan}
                    onOpenLog={onOpenLog}
                  />
                ) : (
                  <ul
                    key={'quiet:' + block.entries[0].entry.scan.id}
                    className="m-0 list-none divide-y divide-line/70 overflow-hidden rounded-2xl border border-line bg-panel/60 p-0"
                  >
                    {block.entries.map(({ entry, time, age, stamp }) => (
                      <QuietScan
                        key={entry.scan.id}
                        entry={entry}
                        time={time}
                        age={age}
                        stamp={stamp}
                        narrowed={false}
                        open={isOpen(entry.scan.id)}
                        limit={rowLimits[entry.scan.id] ?? ROW_PAGE}
                        onToggle={toggleScan}
                        onShowRows={showRows}
                        library={library}
                      />
                    ))}
                  </ul>
                ),
              )}
            </div>
          </section>
        ))}
      </div>
      {remainingScans > 0 && (
        <div className="mt-5 flex justify-center">
          <button
            type="button"
            className={cx(buttonBase, 'border-line bg-panel text-ink')}
            onClick={() => setScanLimit(limit => limit + SCAN_PAGE)}
          >
            {remainingScans <= SCAN_PAGE
              ? `Show ${pluralize(remainingScans, 'older scan')}`
              : `Show ${SCAN_PAGE} older scans · ${remainingScans.toLocaleString()} remaining`}
          </button>
        </div>
      )}
    </section>
  )
}

/** Re-renders only when its props change, not whenever the app shell around it does. */
export default memo(HistoryTab)
