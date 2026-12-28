import { Input } from './ui/input'
import { Spinner } from './ui/spinner'
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group'
import { plural } from '../../../shared/plural'
import { addToList } from '../../../shared/maps'
import { formatBytes } from '../utils'
import { memo, useDeferredValue, useEffect, useId, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import type { BrowserSendRoutes } from '../send-routes'
import { buttonBase, cx } from '../styles'
import ArtBackdrop from './ArtBackdrop'
import { chooseCut } from '../episode-cuts'
import EpisodeCuts from './EpisodeCuts'
import Icon from './Icons'
import MethodPicker from './MethodPicker'
import { bulkDialog } from './bulk-dialog-styles'
import BulkPlanSummary from './BulkPlanSummary'
import { OutcomeLabel, PlanTags, ReleaseSummary, UsenetStatus } from './BulkReviewParts'
import type { BlockedRow, BulkReviewCommand, ReadyRow, RowOutcome, UsenetLine } from '../bulk-review'
import { useBulkReview } from '../useBulkReview'
import type { BulkSession } from '../bulk-session'
import BulkScopeSelector from './BulkScopeSelector'
import { useToast } from './Toast'
import { DetailsSeason } from '../deferred-parts'
import { preloadOnIntent } from '../deferred'

interface Props {
  open: boolean
  session: BulkSession
  routes: BrowserSendRoutes
  preferTarget: boolean
  scanning: boolean
  onClearFilters?: () => void
  onOpenTitle: (titleKey: string) => void
  onClose: () => void
}

type Dispatch = (command: BulkReviewCommand) => void

type OpenTitle = Props['onOpenTitle']

function TitleButton({
  titleKey,
  title,
  className,
  onOpenTitle,
}: {
  titleKey: string
  title: string
  className: string
  onOpenTitle: OpenTitle
}) {
  return (
    <button
      type="button"
      className={cx(
        'touch-target min-w-0 cursor-pointer text-left wrap-anywhere hover:text-accent-bright hover:underline',
        className,
      )}
      aria-label={`Details for ${title}`}
      onClick={() => onOpenTitle(titleKey)}
      {...preloadOnIntent(DetailsSeason.preload)}
    >
      {title}
    </button>
  )
}

const STATUS_ROW: Partial<Record<RowOutcome, string>> = {
  success: 'border-good/50 bg-good/8',
  failure: 'border-bad/50 bg-bad/8',
  pending: 'border-accent/45 bg-accent/8',
  partial: 'border-warn/50 bg-warn/8',
}
function StatusIcon({ status }: { status: RowOutcome | null }) {
  if (status === 'success') return <Icon name="check" size={13} className="text-good" />
  if (status === 'failure') return <Icon name="alert" size={13} className="text-bad" />
  if (status === 'pending') return <Spinner size="xs" />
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
  return line ? <UsenetStatus {...line} /> : null
}

function Notes({ notes }: { notes: string[] }) {
  return notes.map(note => (
    <span key={note} className="basis-full text-xs font-semibold text-warn">
      {note}
    </span>
  ))
}

const UpgradeRow = memo(function UpgradeRow({
  row,
  includeId,
  locked,
  dispatch,
}: {
  row: ReadyRow
  includeId: string
  locked: boolean
  dispatch: Dispatch
}) {
  const { status } = row.outcome
  const { choice, release, sizes } = row
  const name = [row.title, row.season, row.part].filter(Boolean).join(' · ')
  return (
    <div
      data-review-row={row.id}
      className={cx(
        'plan-row min-w-0 border-t border-line py-1 text-sm wrap-anywhere',
        bulkDialog.offscreenRow,
        status && STATUS_ROW[status],
        (row.needsAttention || row.skipped) && 'border-warn/40',
      )}
    >
      <div
        className={cx(
          'plan-row-summary relative flex items-start gap-2 rounded-lg p-2',
          !locked && row.included && 'bg-accent/8',
        )}
      >
        <label className="touch-target inline-flex min-h-9 shrink-0 items-center pr-1">
          <input
            id={includeId}
            type="checkbox"
            className="relative z-10 size-4 accent-accent enabled:cursor-pointer"
            disabled={locked}
            checked={row.included}
            aria-label={`Include ${name}`}
            onChange={event => dispatch({ type: 'include', row: row.id, included: event.target.checked })}
          />
        </label>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1">
            <StatusIcon status={status} />
            <label htmlFor={includeId}>
              <SeasonBadge season={row.season} part={row.part} className="font-bold text-muted" />
            </label>
            {choice && (
              <button
                type="button"
                className={cx(
                  'touch-target inline-flex min-h-9 cursor-pointer items-center gap-1 text-xs font-bold hover:underline',
                  choice.pending ? 'text-warn' : 'text-accent-bright',
                )}
                onClick={() => dispatch({ type: 'expand', row: row.id })}
                aria-expanded={choice.expanded}
              >
                {choice.chosen ? 'Change release' : `Choose 1 of ${choice.count}`}
                <Icon
                  name="chevron-right"
                  size={14}
                  className={cx('transition-transform', choice.expanded && 'rotate-90')}
                />
              </button>
            )}
            {row.method && (
              <div className="ml-auto">
                <MethodPicker
                  method={row.method}
                  label={`Download method for ${row.title}`}
                  onPick={protocol => dispatch({ type: 'pick', row: row.id, protocol })}
                />
              </div>
            )}
          </div>
          <label htmlFor={includeId} className={cx('plan-change relative', !row.included && 'text-muted')}>
            <span className="min-w-0">
              <span className="block text-xs text-muted">In your library</span>
              <strong>{row.current}</strong>
              {sizes?.local && (
                <span title="Current local size" className="plan-size">
                  {sizes.local}
                </span>
              )}
            </span>
            <Icon name="arrow-up" size={16} className="mt-4 rotate-90 text-muted" />
            <span className="min-w-0">
              <span className="block text-xs text-muted">{release?.target ? 'Your target' : 'Upgrade'}</span>
              <strong className={row.included ? 'text-accent-bright' : ''}>
                {release?.releaseGroup || 'Choose a release'}
              </strong>
              {sizes && <span className="plan-size">{sizes.size}</span>}
              {release && (
                <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                  <span>{[release.quality, release.tracker].filter(Boolean).join(' · ')}</span>
                  <PlanTags release={release} />
                </span>
              )}
            </span>
          </label>
          {row.cuts && release && (
            <EpisodeCuts
              view={row.cuts}
              name={name}
              disabled={locked}
              onChoose={file =>
                dispatch({ type: 'cuts', row: row.id, files: chooseCut(release, row.cuts?.chosen ?? [], file) })
              }
            />
          )}
          <Usenet line={row.usenet} />
          <Notes notes={row.notes} />
          <OutcomeLabel {...row.outcome} />
        </div>
      </div>
      {choice?.expanded && (
        <div className="py-3">
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-2">
            {choice.options.map(option => (
              <label
                key={option.index}
                className={cx(
                  'flex items-start gap-2.5 rounded-lg border p-3 transition-colors focus-within:border-accent-bright',
                  locked ? 'cursor-default' : 'cursor-pointer',
                  option.checked ? 'border-accent bg-accent/10' : 'border-line bg-panel hover:border-line-strong',
                )}
              >
                <input
                  type="radio"
                  disabled={locked}
                  name={row.id}
                  className="mt-0.5 size-4 shrink-0 accent-accent"
                  checked={option.checked}
                  onChange={() => dispatch({ type: 'choose', row: row.id, option: option.index })}
                />
                <span className="flex min-w-0 flex-1 flex-col self-stretch">
                  <ReleaseSummary release={option.release} />
                  <span className="mt-auto pt-2 text-xs font-bold tabular-nums text-ink">{option.size}</span>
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

interface UpgradeListProps {
  rows: ReadyRow[]
  locked: boolean
  dispatch: Dispatch
  onOpenTitle: OpenTitle
}

function UpgradeTitle({ rows, locked, dispatch, onOpenTitle }: UpgradeListProps) {
  const id = useId()
  const { title, titleKey, image } = rows[0]
  const count = rows.filter(row => row.included).length
  const all = count === rows.length
  const poster = image && (
    <img
      className="plan-art absolute top-3 left-3 rounded-lg object-cover"
      src={image}
      width="96"
      height="144"
      alt=""
      loading="lazy"
      decoding="async"
      onError={event => {
        event.currentTarget.hidden = true
      }}
    />
  )
  return (
    <section className="plan-title relative mt-3 min-w-0 rounded-card border border-line p-3">
      <ArtBackdrop image={image} />
      <header className="plan-heading">
        <h3 className="min-w-0 text-base font-extrabold">
          <TitleButton titleKey={titleKey} title={title} className="min-h-9" onOpenTitle={onOpenTitle} />
        </h3>
        {rows.length === 1 ? (
          poster && (
            <label htmlFor={`${id}-0`} className={cx(!locked && 'cursor-pointer')}>
              {poster}
            </label>
          )
        ) : (
          <button
            type="button"
            className="touch-target min-h-9 text-xs font-semibold whitespace-nowrap text-muted tabular-nums enabled:cursor-pointer enabled:hover:text-ink"
            disabled={locked}
            aria-label={`${all ? 'Deselect' : 'Select'} all shown upgrades for ${title}, ${count} of ${rows.length} selected`}
            onClick={() => dispatch({ type: 'include-rows', rows: rows.map(row => row.id), included: !all })}
          >
            {poster}
            {count} of {rows.length} selected
          </button>
        )}
      </header>
      {rows.map((row, index) => (
        <UpgradeRow key={row.id} row={row} includeId={`${id}-${index}`} locked={locked} dispatch={dispatch} />
      ))}
    </section>
  )
}

function Upgrades({ rows, locked, dispatch, onOpenTitle }: UpgradeListProps) {
  const titles = new Map<string, ReadyRow[]>()
  for (const row of rows) addToList(titles, row.titleKey, row)
  return [...titles].map(([key, parts]) => (
    <UpgradeTitle key={key} rows={parts} locked={locked} dispatch={dispatch} onOpenTitle={onOpenTitle} />
  ))
}
const UnavailableRow = memo(function UnavailableRow({
  row,
  locked,
  dispatch,
  onOpenTitle,
}: {
  row: BlockedRow
  locked: boolean
  dispatch: Dispatch
  onOpenTitle: OpenTitle
}) {
  return (
    <label
      data-review-row={row.id}
      className={cx(
        'flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warn/25 bg-warn/6 px-3 py-2 text-xs',
        bulkDialog.offscreenRow,
        row.exclusion && !locked && 'cursor-pointer hover:border-warn/60',
      )}
    >
      {row.exclusion && (
        <span className="touch-target inline-flex items-center gap-2">
          <input
            type="checkbox"
            disabled={locked}
            className="size-4 accent-good"
            checked={row.exclusion.included}
            onChange={event => dispatch({ type: 'include', row: row.id, included: event.target.checked })}
            aria-label={`Include unavailable ${row.exclusion.usenet ? 'Usenet choice' : 'release'} · ${row.title}`}
          />
          <span>
            {!row.exclusion.included
              ? 'Not in your plan'
              : row.exclusion.awaited
                ? 'In your plan. Usenet is still being checked for it.'
                : row.exclusion.usenet
                  ? 'Selected Usenet source unavailable. Select row to remove it from your plan.'
                  : 'In your plan, but cannot be downloaded right now. Select row to remove it.'}
          </span>
        </span>
      )}
      <TitleButton
        titleKey={row.titleKey}
        title={row.title}
        className="font-semibold text-ink"
        onOpenTitle={onOpenTitle}
      />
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
    </label>
  )
})

const search = <Row,>(rows: Row[], query: string, words: (row: Row) => (string | undefined)[]) =>
  query ? rows.filter(row => words(row).filter(Boolean).join(' ').toLowerCase().includes(query)) : rows

const readyWords = (row: ReadyRow) => [
  row.title,
  row.season,
  row.part,
  row.current,
  row.release?.releaseGroup,
  ...(row.choice?.options.map(option => option.release.releaseGroup) ?? []),
]

const HANDLES_END =
  'input:not([type="checkbox"], [type="radio"]), select, textarea, [contenteditable], [role="listbox"], dialog'

/**
 * The browser scrolls to where the end was when End was pressed, while the rows it passes on the way grow to their real
 * height. Jumping there passes none.
 */
function useJumpToEnd(open: boolean, plan: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return
    // After a click in the list the key goes to the page body, so only the window sees it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'End' || event.defaultPrevented) return
      if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return
      const target = event.target instanceof Element ? event.target : null
      const side = target?.closest('.plan-side')
      const sideScrolls = side && side.scrollHeight > side.clientHeight && side.clientHeight > 0
      if (target?.closest(HANDLES_END) || sideScrolls || document.querySelector('dialog[open]')) return
      const pane = plan.current?.closest('.app-scroll-pane')
      if (!pane) return
      event.preventDefault()
      pane.scrollTo({ top: pane.scrollHeight, behavior: 'instant' })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, plan])
}

export default function UpgradePlan({
  open,
  session,
  routes,
  preferTarget,
  scanning,
  onClearFilters,
  onOpenTitle,
  onClose,
}: Props) {
  const bulk = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const busy = bulk.busy === 'start'
  const { view, dispatch, renew } = useBulkReview(open, routes, preferTarget, session, bulk)
  const planRef = useRef<HTMLElement>(null)
  const summaryRef = useRef<HTMLElement>(null)
  useJumpToEnd(open, planRef)
  const toast = useToast()
  const [searchText, setSearchText] = useState('')
  const query = useDeferredValue(searchText.trim().toLowerCase())
  if (!open || !view) return null
  const { locked, stage, footer, start, confirmation } = view

  const ready = search(view.ready, query, readyWords)
  const attention = ready.filter(row => row.needsAttention)
  const blocked = search(view.blocked, query, row => [row.title, row.season, row.part, row.sources.title])
  const skipped = search(view.skipped, query, row => [row.title, row.season])
  const outdated = search(view.outdated, query, row => [row.label])
  const issues =
    view.ready.filter(row => row.needsAttention).length + (view.counts.unavailable ?? 0) + view.outdated.length
  const shownIssues = attention.length + blocked.length + skipped.length + outdated.length
  const checked = ready.filter(row => row.included).length
  const hidden = view.ready.filter(row => row.included).length - checked
  const held = scanning
    ? 'A library scan is running. You can download once it finishes.'
    : bulk.locked && !busy
      ? 'Another download operation is running. You can download once it finishes.'
      : null
  const removable = [...ready.filter(row => row.included), ...blocked.filter(row => row.exclusion?.included)]
  const clear = () => {
    const before = bulk.saved
    session.clear()
    toast.show('Plan cleared', 'info', 8000, { label: 'Undo', onClick: () => session.save(before) })
  }
  const onIssues = view.view === 'unavailable'
  const checkStorage =
    (view.plan.preflight?.requires_space_ack && !view.plan.diskSpace) ||
    (view.plan.preflight?.requires_whole_ack && !view.plan.wholeSource)
  return (
    <section ref={planRef} className="upgrade-plan" aria-label="Upgrade plan" aria-busy={busy}>
      <div className="plan-main">
        <BulkScopeSelector
          value={bulk.scope}
          onChange={session.setScope}
          savedCount={bulk.picks.size - view.outdated.length}
          filteredCount={bulk.counts.filtered}
          allCount={bulk.counts.all}
          description={bulk.description}
          disabled={bulk.scopeLocked}
          onClearFilters={onClearFilters}
        />
        <label className="relative mt-3 block">
          <span className="sr-only">Search the upgrade plan</span>
          <Icon
            name="search"
            size={17}
            className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted-dim"
          />
          <Input
            type="search"
            className="w-full pl-10"
            placeholder="Search titles and release groups"
            value={searchText}
            onChange={event => setSearchText(event.target.value)}
          />
        </label>
        <ToggleGroup
          type="single"
          aria-label="Upgrade plan view"
          value={view.view}
          onValueChange={view => dispatch({ type: 'view', view })}
          className="mt-4 flex flex-wrap items-center gap-x-4 border-b border-line-strong text-sm font-bold"
        >
          <ToggleGroupItem className="plan-tab" value="ready">
            Upgrades <span>{view.counts.eligible}</span>
          </ToggleGroupItem>
          <ToggleGroupItem className="plan-tab" value="unavailable">
            Needs attention <span className={issues ? 'text-warn' : ''}>{issues}</span>
          </ToggleGroupItem>
        </ToggleGroup>
        <div className="plan-tools flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-bold">
          {!onIssues && view.counts.eligible > 0 && (
            <>
              <button
                type="button"
                disabled={locked || checked === ready.length}
                onClick={() => dispatch({ type: 'include-rows', rows: ready.map(row => row.id), included: true })}
              >
                {query ? 'Add all shown' : 'Add all upgrades'}
              </button>
              <button
                type="button"
                disabled={locked || !removable.length}
                onClick={() => dispatch({ type: 'include-rows', rows: removable.map(row => row.id), included: false })}
              >
                {query ? 'Remove all shown' : 'Remove all'}
              </button>
              {view.methodChoice && (
                <>
                  <button
                    type="button"
                    disabled={!view.presets.torrent}
                    onClick={() => dispatch({ type: 'pick-all', protocol: 'torrent' })}
                  >
                    All torrents
                  </button>
                  <button
                    type="button"
                    disabled={!view.presets.usenet}
                    onClick={() => dispatch({ type: 'pick-all', protocol: 'usenet' })}
                  >
                    All Usenet where available
                  </button>
                </>
              )}
            </>
          )}
          {stage !== 'finished' && (
            <button
              type="button"
              className="ml-auto inline-flex items-center gap-1"
              disabled={locked}
              onClick={() => dispatch({ type: 'refresh' })}
            >
              <Icon name="refresh" size={14} />
              Refresh review
            </button>
          )}
        </div>
        {query && (
          <p className="mb-3 text-xs text-muted" role="status">
            {onIssues
              ? `Showing ${shownIssues} of ${issues}.`
              : `Showing ${ready.length} of ${plural(view.ready.length, 'upgrade')}.`}
            {hidden > 0 && ` The search hides ${plural(hidden, 'selected upgrade')}, still part of the download.`}
          </p>
        )}
        {view.notices.refreshing && (
          <p className="text-xs text-muted" role="status">
            Refreshing Usenet availability. You can still use sources found earlier.
          </p>
        )}
        {view.notices.checks && (
          <p className="text-xs text-muted" role="status">
            {view.notices.checks}
          </p>
        )}
        {view.notices.usage && <p className="text-xs text-muted wrap-anywhere">{view.notices.usage}</p>}
        {view.notices.error && (
          <p className="text-xs text-warn wrap-anywhere" role="status">
            Usenet refresh failed: {view.notices.error}. Last-known availability remains visible. Refresh the review to
            try again.
          </p>
        )}
        {!onIssues &&
          (ready.length ? (
            <Upgrades rows={ready} locked={locked} dispatch={dispatch} onOpenTitle={onOpenTitle} />
          ) : (
            <p className="my-4 text-sm text-muted">
              {query && view.ready.length ? 'No upgrade matches this search.' : view.emptyText}
            </p>
          ))}
        {onIssues && (
          <section>
            {!!attention.length && (
              <Upgrades rows={attention} locked={locked} dispatch={dispatch} onOpenTitle={onOpenTitle} />
            )}
            {!shownIssues && (
              <p className="my-4 text-sm text-muted">
                {issues ? 'Nothing here matches this search.' : 'No upgrades need attention.'}
              </p>
            )}
            {outdated.length > 0 && (
              <section aria-label="Outdated picks">
                <div className="my-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <h3 className="text-sm font-bold text-warn">Changed or no longer an upgrade</h3>
                  {outdated.length > 1 && (
                    <button
                      type="button"
                      className="touch-target min-h-9 text-xs font-bold text-accent-bright enabled:cursor-pointer enabled:hover:text-ink disabled:opacity-55"
                      disabled={locked}
                      onClick={() => dispatch({ type: 'forget', rows: outdated.map(row => row.id) })}
                    >
                      Remove all {outdated.length}
                    </button>
                  )}
                </div>
                <p className="mb-2 text-xs text-muted">
                  These picks are not downloaded. Remove them, or pick the title&apos;s current release instead.
                </p>
                <ul className="space-y-1.5">
                  {outdated.map(row => (
                    <li
                      key={row.id}
                      className="flex items-center gap-3 rounded-lg border border-warn/25 bg-warn/6 py-1 pr-1 pl-3 text-xs"
                    >
                      <span className="min-w-0 flex-1 font-semibold text-ink wrap-anywhere">{row.label}</span>
                      <button
                        type="button"
                        className="touch-target inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg px-3 font-bold text-accent-bright enabled:cursor-pointer enabled:hover:bg-accent/10 disabled:opacity-55"
                        disabled={locked}
                        aria-label={`Remove ${row.label} from plan`}
                        onClick={() => dispatch({ type: 'forget', rows: [row.id] })}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {blocked.length + skipped.length > 0 && (
              <h3 className="my-3 text-sm font-bold text-warn">Not downloadable right now</h3>
            )}
            <div className="plan-unavailable space-y-1.5">
              {blocked.map(row => (
                <UnavailableRow key={row.id} row={row} locked={locked} dispatch={dispatch} onOpenTitle={onOpenTitle} />
              ))}
              {skipped.map(row => (
                <div
                  key={row.id}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warn/25 bg-warn/6 px-3 py-2 text-xs"
                >
                  <TitleButton
                    titleKey={row.titleKey}
                    title={row.title}
                    className="font-semibold text-ink"
                    onOpenTitle={onOpenTitle}
                  />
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
      <div className="plan-side app-scrollbar">
        <aside className="plan-summary" aria-label="Plan summary" tabIndex={-1} ref={summaryRef}>
          <h3 className="text-base font-extrabold">Plan summary</h3>
          <BulkPlanSummary
            {...view.plan}
            onWholeSource={value => dispatch({ type: 'acknowledge', what: 'whole_source', value })}
            onDiskSpace={value => dispatch({ type: 'acknowledge', what: 'disk_space', value })}
          />
          {!locked && bulk.saved.size > 0 && (
            <button
              type="button"
              className="touch-target cursor-pointer text-xs font-semibold text-muted hover:text-ink"
              onClick={clear}
            >
              Clear plan
            </button>
          )}
        </aside>
        <footer className="plan-footer">
          <button
            type="button"
            className="plan-jump touch-target text-left text-xs font-bold text-accent-bright"
            onClick={() => {
              summaryRef.current?.focus()
              summaryRef.current?.scrollIntoView({ block: 'start' })
            }}
          >
            {view.plan.selectionCount} selected ·{' '}
            {view.plan.checking
              ? 'Checking…'
              : view.plan.error || view.plan.preflight?.unknown_bytes
                ? 'Size unknown'
                : formatBytes(view.plan.preflight?.total_new_bytes ?? 0) || '0 B'}
            <span className={cx('ml-2 underline', checkStorage && 'text-warn')}>
              {checkStorage ? 'Review warnings' : 'View summary'}
            </span>
          </button>
          <span className="plan-notices flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            {held && stage === 'review' && (
              <span className="inline-flex items-center gap-1 font-bold text-warn" role="status">
                <Icon name="info" size={13} />
                {held}
              </span>
            )}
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
                <span className="text-xs text-muted">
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
            ) : stage === 'finished' ? (
              <button type="button" className={bulkDialog.neutralButton} onClick={onClose}>
                Back to library
              </button>
            ) : (
              <button
                type="button"
                className={cx(
                  buttonBase,
                  'border-transparent bg-accent font-bold text-on-accent enabled:hover:bg-accent-bright',
                )}
                onClick={() =>
                  confirmation &&
                  void session.start(confirmation.planId, confirmation.acknowledge, confirmation.rows, renew)
                }
                disabled={start.disabled || held !== null}
                title={held ?? start.title}
              >
                {busy ? <Spinner tone="good" /> : <Icon name="download" size={17} />}
                Download selected
              </button>
            )}
          </div>
        </footer>
      </div>
    </section>
  )
}
