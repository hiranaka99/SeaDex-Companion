import { libraryConnected } from '../../../shared/arr-instances.js'
import {
  memo,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  Fragment,
} from 'react'
import { type ResultItem, type Config, type Status, type GroupedCard, type LibraryFilterRequest } from '../types'
import { groupResults, formatBytes, scrollBackTo } from '../utils'
import { libraryTitles, libraryUpgradeSummary, libraryView, sortLibraryTitles } from '../library-view'
import { STATUS_LABEL } from '../../../shared/season-status'

import { displayDateTime, displayTimeAgo } from '../datetime'
import Card from './Card'
import PlanTitleDetails from './PlanTitleDetails'
import { ComparisonTitles, LibraryViewToggle, planWasOpen, rememberPlanOpen, useLibraryView } from './LibraryView'
import { BulkCancelDialog, UpgradePlan } from '../deferred-parts'
import { preloadOnIntent } from '../deferred'
import ErrorBoundary from './ErrorBoundary'
import Icon, { type IconName } from './Icons'
import { useToast } from './Toast'
import type * as api from '../api'
import { buttonBase, buttonPrimary, control, cx } from '../styles'
import { useLibraryMotion } from '../useLibraryMotion'
import { useBulkSession } from '../useBulkSession'
import { PlanContext } from '../PlanContext'
import { browserSendRoutes } from '../send-routes'
import { outdatedPicks } from '../upgrade-plan'
import { preferencesAreDefault } from '../../../shared/settings'
import { describeSchedule, timeUntilCheck } from '../schedule-text'
import { groupReleaseChanges } from '../release-changes'
import type { LibrarySort, LibraryStatusFilter } from '../library-filters'
import { useLibraryFilters } from '../useLibraryFilters'
import { STATUS_MEANING, STATUS_ORDER, STATUS_PRESENTATION } from '../status-presentation'
import { hasCancelableDownload, subscribeDownloads } from '../download-store'
import { downloadSpace } from '../download-space'
import type { ChangeResults } from '../results-edits'
import { ResultsEditsContext, useLibraryResultsEdits, useResultsEditsOf } from '../useResultsEdits'

interface Props {
  username: string
  active: boolean
  openResultKey: string | null
  onResultOpened: () => void
  results: ResultItem[]
  config: Config | null
  scanStatus: Status
  lastRun: string | null
  onScan: () => void
  onRescanTitle: (libraryKey: string) => Promise<boolean>
  loading: boolean
  loadError: string
  onReloadResults: () => void
  onOpenConfig: () => void
  scanNoticeVisible: boolean
  onChangeResults: ChangeResults
  filterRequest?: (LibraryFilterRequest & { id: number }) | null
}

const PAGE_SIZE = 60
const SORT_LABEL: Record<LibrarySort, string> = {
  recommended: 'Recommended order',
  title: 'Title A–Z',
  size: 'Largest size change',
  changed: 'Latest release change',
}

function cardKey(group: GroupedCard): string {
  return group.key
}

function SkeletonCards() {
  return (
    <div
      className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr))]"
      aria-label="Loading library"
    >
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="overflow-hidden rounded-card border border-line bg-panel">
          <div className="library-card-body">
            <div className="library-card-poster skeleton" />
            <div className="library-card-info">
              <div className="flex flex-col gap-3 p-3">
                <div className="skeleton h-5 w-full rounded-md" />
                <div className="skeleton h-5 w-2/3 rounded-md" />
                <div className="skeleton h-4 w-24 rounded-md" />
              </div>
            </div>
          </div>
          <div className="flex gap-1.5 px-3.5 pb-3.5">
            <div className="skeleton h-8 w-11 rounded-md" />
            <div className="skeleton h-8 w-11 rounded-md" />
          </div>
          <div className="border-t border-line p-3">
            <div className="skeleton h-9 rounded-lg" />
          </div>
        </div>
      ))}
    </div>
  )
}

function Popover({
  label,
  icon,
  badge,
  className,
  panelClassName,
  triggerClassName,
  chevron = true,
  children,
}: {
  label: ReactNode
  icon: IconName
  badge?: number
  className?: string
  panelClassName?: string
  triggerClassName?: string
  chevron?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panelId = useId()

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('focusin', closeOutside)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('focusin', closeOutside)
    }
  }, [open])

  return (
    <div
      ref={root}
      className={cx('relative', className)}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation()
          setOpen(false)
          trigger.current?.focus()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={cx(
          'touch-target inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-control border px-3.5 py-2.5 text-sm font-semibold whitespace-nowrap transition-colors',
          open ? 'border-accent-bright bg-panel text-ink' : 'border-line bg-panel text-ink hover:bg-panel-raised',
          triggerClassName,
        )}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(value => !value)}
      >
        <Icon name={icon} size={16} className="shrink-0 text-muted" />
        {label}
        {badge ? (
          <span className="grid min-w-5 place-items-center rounded-full bg-accent/20 px-1.5 text-xs font-bold tabular-nums text-ink">
            {badge}
          </span>
        ) : null}
        {chevron && (
          <Icon
            name="chevron-down"
            size={14}
            className={cx('shrink-0 text-muted transition-transform', open && 'rotate-180')}
          />
        )}
      </button>
      <div
        id={panelId}
        hidden={!open}
        className={cx(
          'library-popover absolute top-full right-0 z-40 mt-2 w-[min(22rem,calc(100vw-2rem))] rounded-control border border-line-strong bg-panel-raised p-3 shadow-card',
          panelClassName,
        )}
      >
        {open && children}
      </div>
    </div>
  )
}

function StatusGuideList() {
  const rows: { key: string; icon: IconName; tone: string; label: string; meaning: string }[] = [
    ...STATUS_ORDER.map(status => ({
      key: status,
      ...STATUS_PRESENTATION[status],
      label: STATUS_LABEL[status],
      meaning: STATUS_MEANING[status],
    })),
    { key: 'episodes', icon: 'alert', tone: 'text-warn', label: 'Episodes missing', meaning: STATUS_MEANING.episodes },
    {
      key: 'unseen',
      icon: 'clock',
      tone: 'text-accent-bright',
      label: 'Unseen changes',
      meaning: STATUS_MEANING.unseen,
    },
  ]
  return (
    <dl className="m-0 grid gap-2.5">
      {rows.map(row => (
        <div key={row.key} className="grid grid-cols-[18px_minmax(0,1fr)] gap-x-2">
          <Icon name={row.icon} size={15} className={cx('mt-0.5', row.tone)} />
          <dt className="text-sm font-semibold text-ink">{row.label}</dt>
          <dd className="col-start-2 m-0 text-xs leading-relaxed text-muted">{row.meaning}</dd>
        </div>
      ))}
    </dl>
  )
}

function AnimeTab({
  username,
  active,
  openResultKey,
  onResultOpened,
  results,
  config,
  scanStatus,
  lastRun,
  onScan,
  onRescanTitle,
  loading,
  loadError,
  onReloadResults,
  onOpenConfig,
  scanNoticeVisible,
  onChangeResults,
  filterRequest,
}: Props) {
  const { filters, update, reset: resetFilters } = useLibraryFilters(active)
  const { search, source: arr, statusFilter, sort, episodes: showEpisodes, unseen: showUnseen } = filters
  const shownSearch = useDeferredValue(search)
  const unseenFilterRef = useRef<HTMLButtonElement>(null)
  const [page, setPage] = useState(0)
  const libraryViewMode = useLibraryView()
  const comparing = libraryViewMode.mode === 'compare'
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const comparisonRef = useRef<HTMLDivElement>(null)
  const { session: bulkSession, view: bulk } = useBulkSession(active, username)
  const [resumingPlan, setResumingPlan] = useState(planWasOpen)
  const planOpen = bulk.reviewing === 'start'
  const planning = planOpen || resumingPlan
  const leavePlan = () => {
    setResumingPlan(false)
    if (planOpen) bulkSession.close()
  }
  const toast = useToast()
  const edits = useLibraryResultsEdits({
    changeResults: onChangeResults,
    toast,
    rescan: onRescanTitle,
    focusFallback: unseenFilterRef,
  })
  const markingReviewed = useResultsEditsOf(edits, snapshot => snapshot.markingReviewed)
  useEffect(() => {
    if (!active) void edits.send({ type: 'close-match' })
  }, [active])

  useEffect(() => {
    if (!openResultKey) setPage(0)
  }, [shownSearch, arr, statusFilter, sort, showUnseen, showEpisodes])

  useEffect(() => {
    if (!filterRequest) return
    leavePlan()
    resetFilters()
    update('statusFilter', filterRequest.statusFilter)
  }, [filterRequest])

  const allGroups = useMemo(() => groupResults(results), [results])
  useEffect(() => {
    if (!openResultKey) return
    leavePlan()
    const group = allGroups.find(group => group.seasons.some(season => season.key === openResultKey))
    if (group) {
      resetFilters()
      return
    }
    toast.show('This title is no longer in the current library', 'info')
    onResultOpened()
  }, [openResultKey])

  const sources = useMemo(() => {
    const named = [...new Set(allGroups.flatMap(group => group.titles.map(title => title.source)))].sort(
      (left, right) => left.localeCompare(right),
    )
    return named.some(name => name !== 'Sonarr' && name !== 'Radarr') ? named : ['Sonarr', 'Radarr']
  }, [allGroups])
  useEffect(() => {
    if (arr && allGroups.length && !sources.includes(arr)) update('source', '')
  }, [arr, sources, allGroups.length])
  const titles = useMemo(() => libraryTitles(allGroups), [allGroups])
  const orderedTitles = useMemo(() => sortLibraryTitles(titles, sort, showUnseen), [titles, sort, showUnseen])
  const {
    titles: shownTitles,
    groups,
    statusCounts,
    episodeCount,
    unseenTitles,
  } = useMemo(
    () =>
      libraryView(orderedTitles, {
        search: shownSearch,
        source: arr,
        statusFilter,
        episodes: showEpisodes,
        unseen: showUnseen,
      }),
    [orderedTitles, shownSearch, arr, statusFilter, showEpisodes, showUnseen],
  )

  const pageCount = Math.max(1, Math.ceil(groups.length / PAGE_SIZE))
  const requestedIndex = openResultKey
    ? groups.findIndex(group => group.seasons.some(season => season.key === openResultKey))
    : -1
  const currentPage = requestedIndex >= 0 ? Math.floor(requestedIndex / PAGE_SIZE) : Math.min(page, pageCount - 1)
  const visibleGroups = useMemo(
    () => groups.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE),
    [groups, currentPage],
  )
  const requested = groups[requestedIndex]
  const selected = requested ?? visibleGroups.find(group => group.key === selectedKey) ?? visibleGroups[0]
  const statusTotals = useMemo(
    () =>
      groups.reduce<Record<string, number>>((acc, group) => {
        acc[group.titleStatus.kind] = (acc[group.titleStatus.kind] || 0) + 1
        return acc
      }, {}),
    [groups],
  )
  const {
    titles: shownUpgrades,
    download: downloadEstimate,
    growth: totalDelta,
  } = useMemo(() => libraryUpgradeSummary(shownTitles), [shownTitles])
  const shownReviews = useMemo(() => groups.filter(group => group.titleStatus.kind === 'review').length, [groups])
  const sectionLabels = sort === 'recommended' && !showUnseen && Object.keys(statusTotals).length > 1
  const motionRevision = useMemo(() => JSON.stringify(visibleGroups.map(cardKey)), [visibleGroups])
  useLibraryMotion(gridRef, motionRevision, active && !loading && !planning && !comparing)
  useLayoutEffect(() => {
    if (requested) {
      setPage(Math.floor(requestedIndex / PAGE_SIZE))
      setSelectedKey(requested.key)
    }
  }, [requested, requestedIndex])
  useEffect(() => {
    setPage(value => Math.min(value, pageCount - 1))
  }, [pageCount])
  const changePage = (next: number) => {
    setPage(Math.max(0, Math.min(next, pageCount - 1)))
    window.requestAnimationFrame(() => {
      resultsRef.current?.scrollIntoView({ block: 'start' })
      resultsRef.current?.focus({ preventScroll: true })
    })
  }

  const hasUpgrades = useMemo(() => titles.some(title => title.wantedPartCount > 0), [titles])
  const hasCancelable = useSyncExternalStore(subscribeDownloads, hasCancelableDownload)
  const [space, setSpace] = useState<api.DownloadSpaceLocation[]>([])
  useEffect(() => {
    if (!active || loading || !hasUpgrades) return
    let current = true
    downloadSpace
      .read()
      .then(locations => current && setSpace(locations))
      .catch(() => current && setSpace([]))
    return () => {
      current = false
    }
  }, [active, loading, hasUpgrades, lastRun])
  const knownSpace = space.filter(location => location.free_bytes !== null)
  const freeBytes = knownSpace.length ? Math.min(...knownSpace.map(location => location.free_bytes!)) : null
  const spaceShort = freeBytes !== null && downloadEstimate.bytes > freeBytes
  const connected = libraryConnected(config)
  const autoCheckLabel = timeUntilCheck(scanStatus.next_check)
  const scheduleDescription = describeSchedule(config?.scan_schedule)
  const lastScanLabel = lastRun ? `Last scan ${displayTimeAgo(lastRun)}` : 'No completed scan'
  const statusFilters: { value: LibraryStatusFilter; label: string; icon: IconName; tone: string }[] = [
    { value: '', label: 'All', icon: 'library', tone: 'text-ink' },
    ...STATUS_ORDER.map(status => ({ value: status, label: STATUS_LABEL[status], ...STATUS_PRESENTATION[status] })),
  ]
  const activeOptions = [arr, showUnseen || sort === 'recommended' ? '' : SORT_LABEL[sort]].filter(Boolean)
  const activeFilters = [
    shownSearch.trim() ? `Search: ${shownSearch.trim()}` : '',
    ...activeOptions,
    statusFilter ? statusFilters.find(filter => filter.value === statusFilter)?.label : '',
    showEpisodes ? 'Episodes missing' : '',
    showUnseen ? 'Unseen changes' : '',
  ].filter(Boolean)
  const description = activeFilters.join(' · ') || 'Current library results'
  const snapshot = useMemo(
    () => ({
      filtered: groups.flatMap(group => group.seasons),
      all: [...results],
      counts: { filtered: groups.length, all: allGroups.length },
      description,
    }),
    [groups, results, allGroups.length, description],
  )
  useEffect(() => bulkSession.refresh(snapshot), [bulkSession, snapshot])
  useEffect(() => {
    if (!resumingPlan || loading || !active) return
    setResumingPlan(false)
    if (results.length && !openResultKey) bulkSession.open('start', snapshot, plannedCount)
  }, [resumingPlan, loading, active])
  useEffect(() => {
    if (!resumingPlan) rememberPlanOpen(planOpen)
  }, [resumingPlan, planOpen])
  const bulkLocked = scanStatus.running || bulk.locked
  const toolbarSticky = !scanNoticeVisible && !bulk.operationShown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current
    if (!toolbar || !toolbarSticky) return
    const measure = () =>
      sectionRef.current?.style.setProperty('--library-tools-height', `${Math.ceil(toolbar.offsetHeight)}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(toolbar)
    return () => {
      observer.disconnect()
      sectionRef.current?.style.removeProperty('--library-tools-height')
    }
  }, [toolbarSticky, planning])
  const routes = useMemo(() => browserSendRoutes(config), [config])
  const preferTarget = Boolean(config?.release_preferences && !preferencesAreDefault(config.release_preferences))
  const plan = useMemo(
    () => ({ saved: bulk.saved, save: bulkSession.save, locked: bulk.locked }),
    [bulk.saved, bulkSession, bulk.locked],
  )
  const plannedCount = loading ? 0 : bulk.saved.size - outdatedPicks(bulk.saved, results).length
  const [planTitle, setPlanTitle] = useState<string | null>(null)
  const planGroup = active && planOpen ? allGroups.find(group => group.key === planTitle) : undefined
  if (planTitle !== null && !planGroup) setPlanTitle(null)
  const openPlanTitle = (key: string) => {
    if (allGroups.some(group => group.key === key)) setPlanTitle(key)
    else toast.show('This title is no longer in the current library', 'info')
  }
  const dialogFailed = (what: string) => () => {
    leavePlan()
    bulkSession.close()
    toast.show(`${what} could not be shown. Your downloads are unchanged; try opening it again.`, 'error')
  }
  const loadingCount = (count: number) => (loading ? '–' : count)
  const toggleChip = (on: boolean) =>
    cx(
      'toolbar-status-filter touch-target inline-flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold whitespace-nowrap transition-colors',
      on ? 'bg-accent/14 text-ink' : 'text-muted hover:bg-panel hover:text-ink',
    )
  const episodesToggle = (className?: string) => (
    <button
      type="button"
      className={cx(toggleChip(showEpisodes), className)}
      aria-pressed={showEpisodes}
      onClick={() => update('episodes', !showEpisodes)}
    >
      <Icon name="alert" size={15} className="shrink-0 text-warn" />
      <span>Episodes missing</span>
      <span className="toolbar-status-count text-xs tabular-nums text-muted">{loadingCount(episodeCount)}</span>
    </button>
  )

  const content = (
    <section ref={sectionRef}>
      <header className="app-page-header mb-5 flex flex-wrap items-start justify-between gap-4 max-[600px]:mb-2 max-[600px]:items-center max-[600px]:gap-2">
        <div className="min-w-0 max-[600px]:contents">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 max-[600px]:contents">
            <h1 className="m-0 text-3xl font-extrabold tracking-tight max-[600px]:min-h-11 max-[600px]:leading-11 max-[600px]:text-2xl max-[380px]:text-xl">
              Anime library
            </h1>
            <LibraryViewToggle
              mode={planning ? 'plan' : libraryViewMode.mode}
              savedCount={plannedCount}
              planDisabled={!planning && loading}
              choose={next => {
                if (next === 'plan') {
                  if (!planning) bulkSession.open('start', snapshot, plannedCount)
                  return
                }
                leavePlan()
                libraryViewMode.choose(next)
              }}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted max-[600px]:hidden">
            <span className="inline-flex items-center gap-1.5" title={lastRun ? displayDateTime(lastRun) : undefined}>
              <Icon name="clock" size={15} />
              {lastScanLabel}
            </span>
            {autoCheckLabel !== null && (
              <span title={scheduleDescription || undefined}>
                {scheduleDescription} · next in ~{autoCheckLabel}
              </span>
            )}
            {scanStatus.webhook_scan.queued && (
              <span className="text-accent-bright">
                {scanStatus.webhook_scan.sources.length ? 'Webhook scan queued' : 'Import check queued'}
              </span>
            )}
          </div>
        </div>
        {!planning && (
          <div className="library-actions flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={cx(
                buttonBase,
                'library-action justify-center wrap-anywhere max-[600px]:text-xs',
                hasUpgrades ? 'border-line bg-panel text-ink hover:bg-panel-raised' : 'library-action-emphasis',
              )}
              onClick={onScan}
              disabled={!connected || bulkLocked}
            >
              {scanStatus.running ? (
                <span className="size-4 animate-spin rounded-full border-2 border-current/30 border-t-current" />
              ) : (
                <Icon name="play" size={17} className="max-[380px]:hidden" />
              )}
              <span>{scanStatus.running ? 'Scanning…' : 'Scan library'}</span>
            </button>
            {hasCancelable && (
              <button
                type="button"
                className="library-cancel-downloads touch-target inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-control px-3 text-sm font-semibold text-muted transition-colors hover:bg-bad/10 hover:text-bad disabled:cursor-not-allowed disabled:opacity-50 max-[600px]:border max-[600px]:border-line max-[600px]:not-hover:bg-panel"
                title="Review and cancel downloads that have not finished"
                onClick={() => bulkSession.open('cancel', snapshot)}
                {...preloadOnIntent(BulkCancelDialog.preload)}
                disabled={bulkLocked}
              >
                <Icon name="trash" size={17} />
                <span className="max-[600px]:sr-only">Cancel downloads</span>
              </button>
            )}
          </div>
        )}
      </header>

      {loadError && (
        <div
          className="mb-5 flex flex-wrap items-center gap-2.5 rounded-xl border border-bad/30 bg-bad/8 px-4 py-3 text-sm text-bad"
          role="alert"
        >
          <Icon name="alert" size={18} className="shrink-0" />
          <span className="min-w-0 flex-1">Could not load scanned results: {loadError}</span>
          <button
            type="button"
            className={cx(buttonBase, 'border-bad/35 bg-bad/10 text-bad hover:bg-bad/18')}
            onClick={onReloadResults}
          >
            <Icon name="refresh" size={15} />
            Retry
          </button>
          <button
            type="button"
            className={cx(buttonBase, 'border-line bg-panel text-ink hover:text-ink')}
            onClick={onOpenConfig}
          >
            Open Config
          </button>
        </div>
      )}

      {resumingPlan && <SkeletonCards />}
      {!planning && (
        <>
          <div
            ref={toolbarRef}
            className={cx(
              'library-toolbar library-toolbar-refined z-20 mb-5 max-[600px]:mb-2 rounded-2xl border border-line',
              toolbarSticky ? 'sticky top-0' : 'relative',
            )}
          >
            <div className="toolbar-controls flex flex-wrap items-center gap-2.5">
              <label className="toolbar-search relative min-w-0 flex-1 max-[600px]:basis-full">
                <span className="sr-only">Search anime</span>
                <Icon
                  name="search"
                  size={17}
                  className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted-dim"
                />
                <input
                  type="search"
                  className={cx(control, 'w-full pl-10')}
                  placeholder="Search titles and release groups"
                  value={search}
                  onChange={event => update('search', event.target.value)}
                />
              </label>
              <select
                aria-label="Filter by status"
                className={cx(control, 'min-w-0 flex-1 cursor-pointer min-[601px]:hidden')}
                value={statusFilter}
                onChange={event => update('statusFilter', event.target.value as LibraryStatusFilter)}
              >
                {statusFilters.map(filter => (
                  <option key={filter.value} value={filter.value}>
                    {filter.label} ({loadingCount(statusCounts[filter.value])})
                  </option>
                ))}
              </select>
              {episodesToggle('max-[600px]:hidden')}
              <button
                ref={unseenFilterRef}
                type="button"
                className={cx(
                  toggleChip(showUnseen),
                  'max-[600px]:border max-[600px]:border-line max-[600px]:bg-panel max-[600px]:px-3 max-[600px]:py-2.5',
                )}
                aria-label={`Unseen changes (${unseenTitles.length} ${unseenTitles.length === 1 ? 'title' : 'titles'})`}
                aria-pressed={showUnseen}
                onClick={() => update('unseen', !showUnseen)}
              >
                <Icon name="clock" size={15} className="shrink-0 text-accent-bright" />
                <span className="min-[601px]:hidden">Unseen</span>
                <span className="max-[600px]:hidden">Unseen changes</span>
                <span className="toolbar-status-count text-xs tabular-nums text-muted">
                  {loadingCount(unseenTitles.length)}
                </span>
              </button>
              <Popover
                label={<span className="max-[600px]:sr-only">Source &amp; sort</span>}
                icon="filter"
                badge={activeOptions.length}
                className="toolbar-view shrink-0"
                triggerClassName="max-[600px]:min-h-11 max-[600px]:min-w-11 max-[600px]:gap-1 max-[600px]:px-2.5"
              >
                <div className="grid gap-3">
                  <label className="grid gap-1.5 text-xs font-semibold text-muted">
                    Source
                    <select
                      aria-label="Source"
                      className={cx(control, 'w-full cursor-pointer')}
                      value={arr}
                      onChange={event => update('source', event.target.value)}
                    >
                      <option value="">All sources</option>
                      {sources.map(source => (
                        <option key={source} value={source}>
                          {source}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="grid gap-1.5 text-xs font-semibold text-muted">
                    Sort by
                    <select
                      aria-label="Sort library"
                      className={cx(control, 'w-full cursor-pointer disabled:cursor-not-allowed disabled:opacity-60')}
                      value={showUnseen ? 'changed' : sort}
                      disabled={showUnseen}
                      onChange={event => update('sort', event.target.value as LibrarySort)}
                    >
                      {(Object.keys(SORT_LABEL) as LibrarySort[]).map(value => (
                        <option key={value} value={value}>
                          {SORT_LABEL[value]}
                        </option>
                      ))}
                    </select>
                    {showUnseen && (
                      <span className="font-normal text-muted-dim">Latest change first while Unseen changes is on</span>
                    )}
                  </label>
                  <label className="touch-target flex cursor-pointer items-center gap-2.5 rounded-lg px-1 py-1.5 text-sm text-ink min-[601px]:hidden">
                    <input
                      type="checkbox"
                      className="size-4 cursor-pointer accent-accent"
                      checked={showEpisodes}
                      onChange={event => update('episodes', event.target.checked)}
                    />
                    <span className="flex-1">Only titles with missing episodes</span>
                    <span className="text-xs tabular-nums text-muted">{loadingCount(episodeCount)}</span>
                  </label>
                  <details className="library-status-guide-inline border-t border-line pt-2 min-[601px]:hidden">
                    <summary className="touch-target cursor-pointer py-1 text-xs font-semibold text-accent-bright">
                      What the statuses mean
                    </summary>
                    <div className="pt-2">
                      <StatusGuideList />
                    </div>
                  </details>
                </div>
              </Popover>
              <div
                className="toolbar-status-row hidden basis-full flex-wrap items-center gap-1 min-[601px]:flex"
                role="group"
                aria-label="Filter by status"
              >
                {statusFilters.map(filter => (
                  <button
                    key={filter.value || 'all'}
                    type="button"
                    className={toggleChip(statusFilter === filter.value)}
                    aria-pressed={statusFilter === filter.value}
                    onClick={() => update('statusFilter', filter.value)}
                  >
                    <Icon name={filter.icon} size={15} className={cx('shrink-0', filter.tone)} />
                    <span>{filter.label}</span>
                    <span className="toolbar-status-count text-xs tabular-nums text-muted">
                      {loadingCount(statusCounts[filter.value])}
                    </span>
                  </button>
                ))}
                <div className="ml-auto flex items-center gap-1">
                  {activeFilters.length > 0 && (
                    <button
                      type="button"
                      className="touch-target cursor-pointer rounded-lg px-3 py-2 text-xs font-semibold text-accent-bright hover:bg-accent/10"
                      onClick={resetFilters}
                    >
                      Clear filters
                    </button>
                  )}
                  <Popover
                    label={<span className="sr-only">What the statuses mean</span>}
                    icon="info"
                    className="toolbar-guide"
                    triggerClassName="border-transparent bg-transparent px-2.5 py-2 text-xs text-muted hover:bg-panel"
                    chevron={false}
                    panelClassName="w-[min(24rem,calc(100vw-2rem))] p-4"
                  >
                    <h2 className="mt-0 mb-3 text-sm font-bold text-ink">What the statuses mean</h2>
                    <StatusGuideList />
                  </Popover>
                </div>
              </div>
            </div>
            {showUnseen && (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2">
                <span className="min-w-0 flex-1 basis-48 text-xs text-muted">
                  Latest changes first · stays unseen until reviewed
                </span>
                {unseenTitles.length > 0 && (
                  <button
                    type="button"
                    className="touch-target ml-auto cursor-pointer rounded-lg px-3 py-2 text-xs font-semibold text-accent-bright hover:bg-accent/10 disabled:cursor-wait disabled:opacity-60"
                    title="Mark all changes matching the current library filters reviewed, across all pages. You can undo this."
                    disabled={markingReviewed || loading}
                    onClick={() =>
                      void edits.send({
                        type: 'mark-reviewed',
                        ids: unseenTitles.flatMap(({ group }) =>
                          groupReleaseChanges(group).map(({ change }) => change.id),
                        ),
                      })
                    }
                  >
                    {markingReviewed ? 'Marking reviewed…' : 'Mark all reviewed'}
                  </button>
                )}
              </div>
            )}
            {statusFilter === 'upgrade' && (
              <p className="mt-2 mb-0 text-xs text-muted">Includes partially covered titles with available upgrades.</p>
            )}
            <p className="sr-only" role="status" aria-atomic="true">
              {groups.length} matching titles{activeFilters.length ? ` · ${activeFilters.join(' · ')}` : ''}
            </p>
            {activeFilters.length > 0 && (
              <div
                className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2 text-xs text-muted min-[601px]:hidden"
                aria-label="Active library filters"
              >
                <span className="min-w-0 flex-1 wrap-anywhere">
                  {[
                    shownSearch.trim() ? `Search: ${shownSearch.trim()}` : '',
                    ...activeOptions,
                    showEpisodes ? 'Episodes missing' : '',
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'Filtered'}
                </span>
                <button
                  type="button"
                  className="touch-target cursor-pointer rounded-md px-2 py-1 font-semibold text-accent-bright hover:underline"
                  onClick={resetFilters}
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>

          {!loading && results.length > 0 && scanStatus.settings_changed && !scanStatus.running && (
            <div
              className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-warn/30 bg-warn/8 px-4 py-3 text-sm text-ink"
              role="status"
            >
              <Icon name="info" size={18} className="shrink-0 text-warn" />
              <span className="min-w-0 flex-1 basis-56">
                Library scope or release preferences changed. Results not scanned since then still reflect the earlier
                settings.
              </span>
              <button
                type="button"
                className={cx(buttonBase, 'border-warn/35 bg-warn/10 text-ink hover:bg-warn/18')}
                onClick={onScan}
                disabled={!connected || bulkLocked}
              >
                <Icon name="play" size={16} />
                Scan library
              </button>
            </div>
          )}
          {!loading && results.length > 0 && (
            <div className="library-summary" aria-label="Library summary">
              {shownUpgrades > 0 ? (
                <p className="library-summary-facts">
                  <span>
                    <strong>{shownUpgrades}</strong> {shownUpgrades === 1 ? 'title' : 'titles'} can be upgraded
                  </span>
                  {downloadEstimate.bytes > 0 && (
                    <span
                      title={
                        downloadEstimate.unknown
                          ? `${downloadEstimate.unknown} ${downloadEstimate.unknown === 1 ? 'download has' : 'downloads have'} no known size and ${downloadEstimate.unknown === 1 ? 'is' : 'are'} not counted`
                          : 'The default release of every upgrade shown, each torrent counted once'
                      }
                    >
                      <strong>
                        {downloadEstimate.unknown ? '≥' : '≈'}
                        {formatBytes(downloadEstimate.bytes)}
                      </strong>{' '}
                      to download
                    </span>
                  )}
                  {totalDelta === null ? (
                    <span>Library size change unknown</span>
                  ) : (
                    totalDelta !== 0 && (
                      <span title="How much the library grows once the upgrades replace your current files">
                        library {totalDelta > 0 ? 'grows' : 'shrinks'} by{' '}
                        <strong>
                          {totalDelta > 0 ? '+' : '−'}
                          {formatBytes(Math.abs(totalDelta))}
                        </strong>
                      </span>
                    )
                  )}
                  {freeBytes !== null && (
                    <span
                      className={cx('inline-flex items-baseline gap-1', spaceShort && 'library-summary-warn')}
                      title={knownSpace
                        .map(location => `${location.label}: ${formatBytes(location.free_bytes!) || '0 B'} free`)
                        .join('\n')}
                    >
                      <Icon name="hard-drive" size={14} className="self-center" />
                      <strong>{formatBytes(freeBytes) || '0 B'}</strong> free
                      {spaceShort && <span> · not enough for every upgrade</span>}
                    </span>
                  )}
                </p>
              ) : (
                <p className="library-summary-facts">
                  <span>No upgrades available</span>
                </p>
              )}
              {shownReviews > 0 && (
                <p className="library-summary-review">
                  <Icon name={STATUS_PRESENTATION.review.icon} size={14} className="self-center text-warn" />
                  <span>
                    <strong>{shownReviews}</strong> {shownReviews === 1 ? 'match needs' : 'matches need'} review
                  </span>
                </p>
              )}
              <span className="library-summary-count">{groups.length} shown</span>
              <span
                className="library-scan-freshness min-[601px]:hidden"
                title={lastRun ? displayDateTime(lastRun) : undefined}
              >
                {lastScanLabel}
                {autoCheckLabel !== null && ` · next in ~${autoCheckLabel}`}
              </span>
            </div>
          )}
          {(loading || (scanStatus.running && results.length === 0)) && <SkeletonCards />}
          {!loading && results.length > 0 && groups.length > 0 && (
            <div ref={resultsRef} className="library-results" tabIndex={-1} role="region" aria-label="Library results">
              {pageCount > 1 && (
                <nav
                  className="mb-4 flex flex-wrap items-center justify-between gap-2 max-[600px]:mb-2 max-[600px]:justify-end"
                  aria-label="Library pages"
                >
                  <span className="text-xs text-muted max-[600px]:hidden" role="status">
                    {(currentPage * PAGE_SIZE + 1).toLocaleString()}–
                    {Math.min((currentPage + 1) * PAGE_SIZE, groups.length).toLocaleString()} of{' '}
                    {groups.length.toLocaleString()} titles
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className={cx(buttonBase, 'touch-target border-line bg-panel text-xs text-ink')}
                      disabled={currentPage === 0}
                      onClick={() => changePage(currentPage - 1)}
                    >
                      <Icon name="chevron-left" size={15} />
                      <span className="max-[600px]:sr-only">Previous</span>
                    </button>
                    <select
                      className={cx(control, 'text-xs')}
                      aria-label="Library page"
                      value={currentPage}
                      onChange={event => changePage(Number(event.target.value))}
                    >
                      {Array.from({ length: pageCount }, (_, index) => (
                        <option key={index} value={index}>
                          Page {index + 1} of {pageCount}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className={cx(buttonBase, 'touch-target border-line bg-panel text-xs text-ink')}
                      disabled={currentPage >= pageCount - 1}
                      onClick={() => changePage(currentPage + 1)}
                    >
                      <span className="max-[600px]:sr-only">Next</span>
                      <Icon name="chevron-right" size={15} />
                    </button>
                  </div>
                </nav>
              )}
              {comparing ? (
                <div ref={comparisonRef} className="comparison-layout">
                  <ComparisonTitles
                    groups={visibleGroups}
                    selected={selected}
                    onSelect={key => {
                      setSelectedKey(key)
                      if (comparisonRef.current) scrollBackTo(comparisonRef.current)
                    }}
                  />
                  <Card
                    key={selected.key}
                    active={active}
                    comparing
                    group={selected}
                    config={config}
                    openRequested={!!requested}
                    requestedSeason={openResultKey}
                    onOpened={onResultOpened}
                  />
                </div>
              ) : (
                <div
                  ref={gridRef}
                  className="library-grid grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr))]"
                >
                  {visibleGroups.map((group, index) => (
                    <Fragment key={cardKey(group)}>
                      {sectionLabels &&
                        (index === 0 || visibleGroups[index - 1].titleStatus.kind !== group.titleStatus.kind) && (
                          <h2 className="library-section-label" data-status={group.titleStatus.kind}>
                            <Icon
                              name={STATUS_PRESENTATION[group.titleStatus.kind].icon}
                              size={15}
                              className={cx('shrink-0', STATUS_PRESENTATION[group.titleStatus.kind].tone)}
                            />
                            {STATUS_LABEL[group.titleStatus.kind]}
                            <span>{statusTotals[group.titleStatus.kind]}</span>
                          </h2>
                        )}
                      <Card
                        active={active}
                        openRequested={group.seasons.some(season => season.key === openResultKey)}
                        onOpened={onResultOpened}
                        group={group}
                        config={config}
                      />
                    </Fragment>
                  ))}
                </div>
              )}
            </div>
          )}
          {!loading && !loadError && results.length === 0 && !scanStatus.running && (
            <div className="rounded-2xl border border-dashed border-line-strong bg-panel/45 px-6 py-16 text-center">
              <span className="mx-auto mb-4 grid size-14 place-items-center rounded-2xl bg-accent/10 text-accent-bright">
                <Icon name="library" size={26} />
              </span>
              <h2 className="mb-2 text-lg font-bold">
                {connected ? 'Your library is ready to be scanned' : 'Connect your library first'}
              </h2>
              <p className="mx-auto mb-5 max-w-md text-sm text-muted">
                {connected
                  ? 'Compare your Sonarr and Radarr collection with the best releases available on SeaDex.'
                  : 'Configure Sonarr or Radarr before running your first scan.'}
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  className={connected ? buttonPrimary : cx(buttonBase, 'border-line bg-panel text-ink hover:text-ink')}
                  onClick={onScan}
                  disabled={!connected}
                >
                  <Icon name="play" size={17} />
                  Scan library
                </button>
                <button
                  type="button"
                  className={connected ? cx(buttonBase, 'border-line bg-panel text-ink hover:text-ink') : buttonPrimary}
                  onClick={onOpenConfig}
                >
                  <Icon name="settings" size={17} />
                  Open Config
                </button>
              </div>
            </div>
          )}
          {!loading && results.length > 0 && groups.length === 0 && (
            <div className="rounded-2xl border border-dashed border-line-strong px-4 py-14 text-center">
              <Icon name={showUnseen ? 'check' : 'filter'} size={26} className="mx-auto mb-3 text-muted-dim" />
              <h2 className="mb-1 text-lg font-bold">{showUnseen ? 'No unseen changes' : 'No matching titles'}</h2>
              <p className="mb-4 text-sm text-muted">
                {showUnseen
                  ? 'New release changes will appear here after future scans. Other library filters still apply.'
                  : 'Try changing or clearing the active filters.'}
              </p>
              <button
                type="button"
                className="touch-target cursor-pointer text-sm font-bold text-accent-bright"
                onClick={resetFilters}
              >
                Clear filters
              </button>
            </div>
          )}
        </>
      )}
      <ErrorBoundary resetKey={bulk.reviewing} onError={dialogFailed('The upgrade plan')}>
        <UpgradePlan
          open={active && planOpen}
          session={bulkSession}
          routes={routes}
          preferTarget={preferTarget}
          scanning={scanStatus.running}
          onClearFilters={activeFilters.length ? resetFilters : undefined}
          onOpenTitle={openPlanTitle}
          onClose={bulkSession.close}
        />
      </ErrorBoundary>
      {planGroup && (
        <PlanTitleDetails key={planGroup.key} group={planGroup} config={config} onClosed={() => setPlanTitle(null)} />
      )}
      <ErrorBoundary resetKey={bulk.reviewing} onError={dialogFailed('The download cancellation review')}>
        {active && bulk.reviewing === 'cancel' && (
          <BulkCancelDialog
            open
            results={results}
            busy={bulk.busy === 'cancel'}
            onConfirm={(recordIds, deleteFiles) => void bulkSession.cancel(recordIds, deleteFiles)}
            onClose={bulkSession.close}
          />
        )}
      </ErrorBoundary>
    </section>
  )
  return (
    <ResultsEditsContext.Provider value={edits}>
      <PlanContext.Provider value={plan}>{content}</PlanContext.Provider>
    </ResultsEditsContext.Provider>
  )
}

export default memo(AnimeTab)
