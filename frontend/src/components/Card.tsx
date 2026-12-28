import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { type GroupedCard, type ResultItem, type Config } from '../types'
import { formatBytes, scrollBackTo, seasonLabel } from '../utils'
import { cx } from '../styles'
import Icon from './Icons'
import BrandLogo from './BrandLogo'
import DownloadsPanel from './DownloadsPanel'
import ErrorBoundary, { PageErrorFallback } from './ErrorBoundary'
import { DetailsSeason } from '../deferred-parts'
import { preloadOnIntent } from '../deferred'
import ArtBackdrop from './ArtBackdrop'
import SeasonBadge from './SeasonBadge'
import TitlePlanMarker from './TitlePlanMarker'
import { presentReleaseChange } from '../release-changes'
import ReleaseChangeLine from './ReleaseChangeLine'
import { useResultsEdits } from '../useResultsEdits'
import { STATUS_PRESENTATION } from '../status-presentation'
import { POSTER_HEIGHT, POSTER_WIDTH, TitleChanges, TitleLinks } from './TitleDetails'
import { watchOverflow } from '../overflow-watch'
import { useTitleDetails } from '../useTitleDetails'
import { missingEpisodesText } from '../title-summary'
import { resultFinder } from '../../../shared/ids'

interface CardProps {
  active: boolean
  openRequested?: boolean
  comparing?: boolean
  requestedSeason?: string | null
  onOpened?: () => void
  onDetailsOpen?: (card: string | null) => void
  /** Kept mounted only for its open Details, as the title is no longer on the page behind them. */
  offPage?: boolean
  group: GroupedCard
  config: Config | null
}

const CARD_BASE =
  'group/card relative flex flex-col overflow-hidden rounded-card border border-line bg-panel transition-opacity duration-200'
function Card({
  active,
  openRequested,
  onOpened,
  onDetailsOpen,
  offPage,
  group,
  config,
  comparing,
  requestedSeason,
}: CardProps) {
  const comparisonRef = useRef<HTMLDivElement>(null)
  const [seasonKey, setSeasonKey] = useState(requestedSeason)
  const selectSeason = useCallback((season: ResultItem) => {
    setSeasonKey(season.key)
    if (comparisonRef.current) scrollBackTo(comparisonRef.current)
  }, [])
  const {
    view,
    dispatch,
    titleId,
    unseenChanges,
    detailsOpen,
    open: openDetails,
    preload: preloadDetails,
    dialogs,
  } = useTitleDetails(group, config, { active, inline: comparing })
  const copyRef = useRef<HTMLDivElement>(null)
  const [copyOverflows, setCopyOverflows] = useState(false)
  const posterRef = useRef<HTMLDivElement>(null)
  const [posterOnScreen, setPosterOnScreen] = useState(false)
  const [markingReviewed, sendEdit] = useResultsEdits(edits => edits.markingReviewed)
  const srcClass = group.arr === 'Sonarr' ? 'sonarr' : 'radarr'
  const namedSource = group.source !== group.arr
  const titleKind = group.titleStatus.kind

  // A poster on screen when its card mounts loads first; the browser fetches the rest as the reader scrolls near them.
  // Measuring before paint switches the image to eager before its lazy load is scheduled.
  useLayoutEffect(() => {
    const frame = posterRef.current?.getBoundingClientRect()
    if (frame && frame.height > 0 && frame.bottom > 0 && frame.top < window.innerHeight) setPosterOnScreen(true)
  }, [])

  useEffect(() => {
    const copy = copyRef.current
    if (!copy) return
    return watchOverflow(copy, setCopyOverflows)
  }, [group.title, titleKind, comparing])

  const handleOpenDetails = () => openDetails(null)

  useEffect(() => {
    if (active && openRequested) {
      if (requestedSeason) setSeasonKey(requestedSeason)
      if (comparing) {
        comparisonRef.current?.scrollIntoView({ block: 'nearest' })
        comparisonRef.current?.focus({ preventScroll: true })
      } else handleOpenDetails()
      onOpened?.()
    }
  }, [active, openRequested, requestedSeason, comparing])

  useEffect(() => {
    if (!detailsOpen) return
    onDetailsOpen?.(group.key)
    return () => onDetailsOpen?.(null)
  }, [detailsOpen, group.key, onDetailsOpen])

  const seasonCount = group.seasons.length
  const changeIds = unseenChanges.map(({ change }) => change.id)
  const { upgradableSeasons, sizeDelta: delta, missingEpisodes } = view.title

  const handleSeasonSelect = useCallback(
    (season: ResultItem) => openDetails(group.seasons.indexOf(season)),
    [group.seasons, openDetails],
  )
  const selected =
    (seasonKey && resultFinder(group.seasons)(seasonKey)) || group.seasons[view.title.walk?.targets[0] ?? 0]
  const seasonView = view.details?.seasons[selected.key]
  const downloads =
    comparing && seasonView
      ? view.downloads.active.filter(
          entry =>
            !seasonView.rows.some(row => row.transfers.some(transfer => transfer.entry.record_id === entry.record_id)),
        )
      : view.downloads.active
  const unit = group.arr === 'Radarr' ? 'movie' : 'season'
  const statusBadge = (
    <div className="library-status-badge" data-library-status={titleKind}>
      <span className="library-status-label">
        <Icon name={STATUS_PRESENTATION[titleKind].icon} size={14} className="shrink-0" />
        <span>{group.titleStatus.label}</span>
      </span>
      {titleKind === 'partial' && upgradableSeasons > 0 && (
        <span className="library-status-upgrades">
          <Icon name="arrow-up" size={13} className="shrink-0" />
          <span>
            {upgradableSeasons} {unit}
            {upgradableSeasons === 1 ? '' : 's'} upgradable
          </span>
        </span>
      )}
    </div>
  )

  return (
    <>
      <article
        hidden={offPage}
        data-library-key={group.key}
        data-library-status={titleKind}
        data-needs-action={titleKind === 'review' || upgradableSeasons > 0 ? 'true' : 'false'}
        className={cx(CARD_BASE, 'library-card-readable', comparing && 'library-comparison')}
      >
        <div className={cx('library-card-body', titleKind === 'missing' && 'grayscale')}>
          <ArtBackdrop image={group.image} />
          <div ref={posterRef} className="library-card-poster">
            <span className="absolute inset-0 grid place-items-center text-muted-dim" aria-hidden="true">
              <Icon name="library" size={32} />
            </span>
            {group.image && (
              <img
                className="absolute inset-0 h-full w-full object-cover"
                src={group.image}
                alt=""
                width={POSTER_WIDTH}
                height={POSTER_HEIGHT}
                loading={posterOnScreen ? 'eager' : 'lazy'}
                fetchPriority={posterOnScreen ? 'high' : 'auto'}
                decoding="async"
                onError={event => {
                  event.currentTarget.style.display = 'none'
                }}
              />
            )}
          </div>
          <div className="library-card-info">
            {statusBadge}
            <div
              ref={copyRef}
              className="library-card-copy app-scrollbar"
              tabIndex={copyOverflows ? 0 : undefined}
              role={copyOverflows ? 'group' : undefined}
              aria-label={copyOverflows ? `${group.title}: scroll to read the full title` : undefined}
            >
              <h3 className="anime-art-title text-ink wrap-anywhere" title={group.title}>
                {group.title}
              </h3>
              {comparing && seasonCount > 1 && (
                <p className="comparison-overview mt-2 text-sm text-muted wrap-anywhere">
                  {seasonCount} {unit}s{view.title.facts && ' · ' + view.title.facts}
                </p>
              )}
            </div>
            <div
              className="library-card-seasons flex flex-wrap gap-1.5"
              role="group"
              aria-label={`${group.title}: ${seasonCount} ${unit}${seasonCount === 1 ? '' : 's'}`}
            >
              {(comparing ? group.seasons : group.seasons.slice(0, 6)).map(season => {
                const summary = view.seasons[season.key]
                return (
                  summary && (
                    <SeasonBadge
                      key={season.key}
                      season={season}
                      summary={summary}
                      onSelect={comparing ? selectSeason : handleSeasonSelect}
                      selected={comparing ? season === selected : undefined}
                      onIntent={comparing ? undefined : preloadDetails}
                      animeTitle={group.title}
                    />
                  )
                )
              })}
              {!comparing && seasonCount > 6 && (
                <button
                  type="button"
                  className="relative cursor-pointer rounded-md border border-line bg-panel-raised px-2 py-1 text-xs font-bold text-muted hover:text-ink"
                  onClick={handleOpenDetails}
                  {...preloadOnIntent(preloadDetails)}
                  title={`View all ${seasonCount} seasons in Details`}
                >
                  +{seasonCount - 6}
                  <span className="sr-only"> more seasons; open Details to view all {seasonCount} seasons</span>
                </button>
              )}
            </div>
          </div>
          {comparing && (
            <div className="col-span-full min-w-0">
              <TitleLinks group={group} />
              <TitleChanges unseenChanges={unseenChanges} />
            </div>
          )}
        </div>
        {comparing && (
          <div ref={comparisonRef} tabIndex={-1} className="season-comparison anime-details-body min-w-0 px-3.5">
            <ErrorBoundary
              resetKey={selected.key}
              fallback={(error, reset) => <PageErrorFallback what="Release details" error={error} reset={reset} />}
            >
              <Suspense
                fallback={
                  <p role="status" className="py-4 text-sm text-muted">
                    Loading release details…
                  </p>
                }
              >
                {active && seasonView && (
                  <DetailsSeason
                    key={selected.key}
                    sectionId={titleId + '-season'}
                    r={selected}
                    view={seasonView}
                    dispatch={dispatch}
                    inline
                    defaultOpen
                  />
                )}
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
        {!comparing && unseenChanges.length > 0 && (
          <div
            className="mx-3.5 mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 max-[600px]:mx-3"
            aria-label={`Unseen changes for ${group.title}`}
          >
            <div className="min-w-0 flex-1 space-y-1">
              {unseenChanges.slice(0, 2).map(({ season, change }) => (
                <ReleaseChangeLine
                  key={change.id}
                  detail={presentReleaseChange(change)}
                  context={seasonLabel(season)}
                />
              ))}
              {unseenChanges.length > 2 && (
                <p className="m-0 text-xs text-muted">+{unseenChanges.length - 2} more in Details</p>
              )}
            </div>
            <button
              type="button"
              className="touch-target cursor-pointer rounded-lg px-2 py-2 text-xs font-semibold text-muted hover:bg-panel-raised hover:text-ink disabled:cursor-wait disabled:opacity-60"
              aria-label={`Mark changes for ${group.title} reviewed`}
              disabled={markingReviewed}
              onClick={() => void sendEdit({ type: 'mark-reviewed', ids: changeIds })}
            >
              Mark reviewed
            </button>
          </div>
        )}
        {downloads.length > 0 && (
          <div className="border-t border-line px-3.5 py-3 max-[600px]:px-3">
            <DownloadsPanel
              downloads={downloads}
              busyId={view.downloads.busy}
              onPause={entry => void dispatch({ type: 'pause', entry })}
              onResume={entry => void dispatch({ type: 'resume', entry })}
              onRemove={entry => void dispatch({ type: 'ask-remove', entry })}
            />
          </div>
        )}
        {!comparing && (
          <footer className="mt-auto flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-3.5 py-2 max-[600px]:px-3">
            <div className="flex min-w-0 grow basis-24 flex-wrap items-center gap-x-2 gap-y-1 wrap-anywhere">
              {delta === null ? (
                <span className="text-xs text-muted-dim">Size change unknown</span>
              ) : delta !== 0 ? (
                <span className="relative text-xs text-muted">
                  <span className="sr-only">{group.title}: Estimated library size change: </span>
                  <strong className="tabular-nums">
                    {delta > 0 ? '+' : ''}
                    {formatBytes(delta)}
                  </strong>
                  {delta > 0 && <span className="ml-1 text-muted-dim max-[600px]:hidden">if upgraded</span>}
                </span>
              ) : (
                unit === 'season' && (
                  <span className="text-xs text-muted-dim">
                    {seasonCount} {seasonCount === 1 ? 'season' : 'seasons'}
                  </span>
                )
              )}
              {missingEpisodes > 0 && <span className="text-xs text-warn">{missingEpisodesText(missingEpisodes)}</span>}
            </div>
            <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
              {group.arr_url ? (
                <a
                  className={cx(
                    'touch-target shrink-0 rounded-lg transition-colors hover:bg-panel-raised',
                    namedSource
                      ? 'inline-flex h-8 max-w-36 items-center gap-1.5 px-1.5 hover:no-underline'
                      : 'grid size-8 place-items-center',
                  )}
                  href={group.arr_url}
                  target="_blank"
                  rel="noopener"
                  title={`Open ${group.title} in ${group.source}`}
                  aria-label={`Open ${group.title} in ${group.source} (new tab)`}
                >
                  <BrandLogo name={srcClass} size={20} />
                  {namedSource && (
                    <span className="min-w-0 truncate text-xs font-semibold text-muted">{group.source}</span>
                  )}
                </a>
              ) : (
                <span
                  className={cx(
                    'shrink-0 rounded-lg',
                    namedSource
                      ? 'inline-flex h-8 max-w-36 items-center gap-1.5 px-1.5'
                      : 'grid size-8 place-items-center',
                  )}
                  title={group.source}
                  role={namedSource ? undefined : 'img'}
                  aria-label={namedSource ? undefined : `Source: ${group.source}`}
                >
                  <BrandLogo name={srcClass} size={20} />
                  {namedSource && (
                    <span className="min-w-0 truncate text-xs font-semibold text-muted">{group.source}</span>
                  )}
                </span>
              )}
              <TitlePlanMarker seasons={group.seasons} />
              <button
                className="touch-target inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent/8 px-3 py-2 text-xs font-semibold text-accent-bright transition-colors hover:bg-accent/16"
                type="button"
                aria-label={`Details for ${group.title}`}
                onClick={handleOpenDetails}
                {...preloadOnIntent(preloadDetails)}
              >
                Details <Icon name="chevron-right" size={15} />
              </button>
            </div>
          </footer>
        )}
      </article>
      {dialogs}
    </>
  )
}

export default memo(Card)
