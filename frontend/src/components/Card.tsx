import { errorMessage } from '../../../shared/errors.js'
import { useReleaseActions } from '../useReleaseActions'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type GroupedCard, type ResultItem, type Config } from '../types'
import { seasonAnilistIds } from '../../../shared/season-parts'
import { seasonStatus } from '../../../shared/season-status'
import { seasonLabel, cardSizeDelta, detailsSeasonName } from '../utils'
import * as api from '../api'
import { cx } from '../styles'
import Icon from './Icons'
import BrandLogo from './BrandLogo'
import { useToast } from './Toast'
import DownloadsPanel from './DownloadsPanel'
import { clientName, type DownloadEntry } from '../download-entry'
import ConfirmDialog from './ConfirmDialog'
import ErrorBoundary from './ErrorBoundary'
import { DetailsSeason, MappingDialog } from '../deferred-parts'
import { preloadOnIntent, showChunkFailure } from '../deferred'
import SeasonBadge from './SeasonBadge'
import LibrarySizeChange from './LibrarySizeChange'
import { groupReleaseChanges, presentReleaseChange } from '../release-changes'
import ReleaseChangeLine from './ReleaseChangeLine'
import { withIgnoreRule } from '../ignore-rules'
import type { ChangeResults } from '../useLibraryData'
import { STATUS_PRESENTATION } from '../status-presentation'
import TitleDetails, { POSTER_HEIGHT, POSTER_WIDTH } from './TitleDetails'
import { watchOverflow } from '../overflow-watch'
import { titleFiles, titleKeysOf } from '../title-files'

interface CardProps {
  active: boolean
  openRequested?: boolean
  onOpened?: () => void
  group: GroupedCard
  config: Config | null
  /** Shows a change to the results at once and makes it on the server; see the library data hook. */
  onChangeResults: ChangeResults
  /** Rescans the title a library key names. */
  onRescan: (libraryKey: string) => void
  reviewingChanges: boolean
  onReviewChanges: (ids: string[]) => Promise<void>
}

const CARD_BASE =
  'group/card relative flex flex-col overflow-hidden rounded-card border border-line bg-panel transition-opacity duration-200'
function Card({
  active,
  openRequested,
  onOpened,
  group,
  config,
  onChangeResults,
  onRescan,
  reviewingChanges,
  onReviewChanges,
}: CardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [detailsVisible, setDetailsVisible] = useState(false)
  /** The season a season badge opened Details on; null when they opened on the title. */
  const [initialSeason, setInitialSeason] = useState<number | null>(null)
  const [removeTarget, setRemoveTarget] = useState<DownloadEntry | null>(null)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const [mappingOpen, setMappingOpen] = useState(false)
  const [mappingSeason, setMappingSeason] = useState<ResultItem | null>(null)
  const [ruleBusy, setRuleBusy] = useState('')
  const closing = useRef(false)
  const openFrame = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const copyRef = useRef<HTMLDivElement>(null)
  const [copyOverflows, setCopyOverflows] = useState(false)
  const posterRef = useRef<HTMLDivElement>(null)
  const [posterOnScreen, setPosterOnScreen] = useState(false)
  const toast = useToast()
  const srcClass = group.arr === 'Sonarr' ? 'sonarr' : 'radarr'
  // An additional instance is named on the card, so the same anime in two libraries can be told apart.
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
  }, [group.title, titleKind])

  const {
    view,
    dispatch,
    open: openReleaseActions,
  } = useReleaseActions(group, config, {
    notify: toast.show,
    detailsOpen: detailsOpen && !closing.current,
    confirmRemove: entry => {
      setDeleteFiles(false)
      setRemoveTarget(entry)
    },
  })

  const openDetails = useCallback(
    (season: number | null) => {
      const open = () => {
        // Details already on their way out finish closing; the store must not open under them.
        if (closing.current) return
        // In the same update as the details themselves, so their first render shows the seasons.
        openReleaseActions()
        setInitialSeason(season)
        setDetailsVisible(false)
        setDetailsOpen(true)
      }
      // Details open complete once their code is in. Code that cannot be fetched says so from inside the details.
      if (DetailsSeason.isReady()) open()
      else DetailsSeason.ready().then(open, open)
    },
    [openReleaseActions],
  )
  const handleOpenDetails = useCallback(() => openDetails(null), [openDetails])

  useEffect(() => {
    if (!active) {
      setDetailsOpen(false)
      setMappingOpen(false)
      setRemoveTarget(null)
    } else if (openRequested) {
      handleOpenDetails()
      onOpened?.()
    }
  }, [active, openRequested])

  const seasonCount = group.seasons.length
  const unseenChanges = useMemo(() => groupReleaseChanges(group), [group.seasons])
  const changeIds = unseenChanges.map(({ change }) => change.id)
  const seasonStatuses = useMemo(() => group.seasons.map(seasonStatus), [group.seasons])
  const upgradableSeasonCount = seasonStatuses.filter(status => status.upgradeAvailable).length
  const delta = cardSizeDelta(group)

  useEffect(() => {
    return () => {
      if (openFrame.current !== null) window.cancelAnimationFrame(openFrame.current)
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    }
  }, [])

  const requestClose = () => {
    if (closing.current) return
    closing.current = true
    if (openFrame.current !== null) {
      window.cancelAnimationFrame(openFrame.current)
      openFrame.current = null
    }
    setDetailsVisible(false)
    closeTimer.current = window.setTimeout(() => {
      closing.current = false
      setDetailsOpen(false)
    }, 220)
  }

  useEffect(() => {
    if (!detailsOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    openFrame.current = window.requestAnimationFrame(() => {
      setDetailsVisible(true)
      openFrame.current = null
    })
    // Details opened on a season have already moved focus to it.
    if (initialSeason === null) closeRef.current?.focus()
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [detailsOpen])

  /**
   * As the pointer rests on or focus reaches an entry to Details: loads their code, and the title manifests their file
   * lists read, so the files are usually in by the time Details open.
   */
  const preloadDetails = useCallback(() => {
    DetailsSeason.preload()
    for (const libraryKey of titleKeysOf(group.seasons)) titleFiles.load(libraryKey)
  }, [group.seasons])
  // Stable while the card's seasons are, so its season badges skip the card's other updates.
  const handleSeasonSelect = useCallback(
    (season: ResultItem) => openDetails(group.seasons.indexOf(season)),
    [group.seasons, openDetails],
  )
  const openMapping = useCallback((season: ResultItem | null) => {
    setMappingSeason(season)
    setMappingOpen(true)
  }, [])

  const toggleExclusion = async (season: ResultItem, part: string, excluded: boolean) => {
    if (!season.library_key) return
    const id = `${season.key}:${part || '*'}`
    setRuleBusy(id)
    try {
      // The rule shows at once; the server is told alongside.
      const libraryKey = season.library_key
      await onChangeResults(
        shown => withIgnoreRule(shown, { libraryKey, season: season.season, part, ignored: excluded }),
        () => api.setExclusion(libraryKey, season.season, part, excluded),
      )
      toast.show(
        `${part || seasonLabel(season)} ${excluded ? 'ignored' : 'restored'} for bulk downloads and notifications`,
        'success',
      )
    } catch (error) {
      toast.show('Could not update the exclusion: ' + errorMessage(error), 'error')
    } finally {
      setRuleBusy('')
    }
  }

  // Stable for Release details' seasons, which skip a render while their own view is unchanged.
  const latestToggleIgnored = useRef(toggleExclusion)
  latestToggleIgnored.current = toggleExclusion
  const handleToggleIgnored = useCallback(
    (season: ResultItem, part: string, ignored: boolean) => void latestToggleIgnored.current(season, part, ignored),
    [],
  )

  const applyMapping = async (anilistIds: number[] | null) => {
    const libraryKey = mappingSeason?.library_key || group.seasons[0]?.library_key
    if (!libraryKey) throw new Error('Run a new scan before correcting this match')
    if (mappingSeason?.season) await api.setSeasonMappingOverride(libraryKey, mappingSeason.season, anilistIds)
    else await api.setMappingOverride(libraryKey, anilistIds?.[0] ?? null)
    setMappingOpen(false)
    toast.show(
      anilistIds
        ? `AniList match saved${mappingSeason ? ` for ${detailsSeasonName(mappingSeason)}` : ''}; rescanning this title`
        : 'Automatic AniList matching restored; rescanning this title',
      'success',
    )
    onRescan(libraryKey)
  }

  const statusBadge = (
    <div className="library-status-badge" data-library-status={titleKind}>
      <span className="library-status-label">
        <Icon name={STATUS_PRESENTATION[titleKind].icon} size={14} className="shrink-0" />
        <span>{group.titleStatus.label}</span>
      </span>
      {titleKind === 'partial' && upgradableSeasonCount > 0 && (
        <span className="library-status-upgrades">
          <Icon name="arrow-up" size={13} className="shrink-0" />
          <span>
            {upgradableSeasonCount}{' '}
            {group.arr === 'Radarr'
              ? upgradableSeasonCount === 1
                ? 'movie'
                : 'movies'
              : upgradableSeasonCount === 1
                ? 'season'
                : 'seasons'}{' '}
            upgradable
          </span>
        </span>
      )}
    </div>
  )
  const unit = group.arr === 'Radarr' ? 'movie' : 'season'

  return (
    <>
      <article
        data-library-key={group.key}
        data-library-status={titleKind}
        data-needs-action={titleKind === 'review' || upgradableSeasonCount > 0 ? 'true' : 'false'}
        className={cx(CARD_BASE, 'library-card-readable')}
      >
        <div className={cx('library-card-body', titleKind === 'missing' && 'grayscale')}>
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
            {/* The backdrop reuses the poster the card already loads; only a card without one falls back to its banner. */}
            {(group.image || group.banner) && (
              <img
                src={group.image || group.banner || undefined}
                alt=""
                loading="lazy"
                fetchPriority="low"
                decoding="async"
                className={cx('library-card-banner', group.image && 'library-card-backdrop')}
                onError={event => {
                  event.currentTarget.style.display = 'none'
                }}
              />
            )}
            <div
              ref={copyRef}
              className="library-card-copy app-scrollbar"
              tabIndex={copyOverflows ? 0 : undefined}
              role={copyOverflows ? 'group' : undefined}
              aria-label={copyOverflows ? `${group.title}: scroll to read the full title` : undefined}
            >
              <h3
                className="anime-art-title relative m-0 text-lg leading-snug font-bold text-white wrap-anywhere"
                title={group.title}
              >
                {group.title}
              </h3>
            </div>
            <div className="library-status-banner app-scrollbar">{statusBadge}</div>
          </div>
        </div>
        <div
          className="library-card-seasons flex flex-wrap gap-1.5 px-3.5 pb-3.5 max-[600px]:px-3 max-[600px]:pb-3"
          role="group"
          aria-label={`${group.title}: ${seasonCount} ${unit}${seasonCount === 1 ? '' : 's'}`}
        >
          {group.seasons.slice(0, 6).map(season => {
            // The store reads a new season once the card's inputs reach it, before anything is painted.
            const summary = view.seasons[season.key]?.badge
            return (
              summary && (
                <SeasonBadge
                  key={season.key}
                  season={season}
                  summary={summary}
                  onSelect={handleSeasonSelect}
                  onIntent={preloadDetails}
                  animeTitle={group.title}
                  className="rounded-md border px-2 py-1 text-xs font-extrabold"
                />
              )
            )
          })}
          {seasonCount > 6 && (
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
        {unseenChanges.length > 0 && (
          <div
            className="library-unseen-summary mx-3.5 mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 max-[600px]:mx-3"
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
              disabled={reviewingChanges}
              onClick={() => void onReviewChanges(changeIds)}
            >
              Mark reviewed
            </button>
          </div>
        )}
        {view.downloads.active.length > 0 && (
          <div className="border-t border-line px-3.5 py-3 max-[600px]:px-3">
            <DownloadsPanel
              downloads={view.downloads.active}
              busyId={view.downloads.busy}
              onPause={entry => void dispatch({ type: 'pause', entry })}
              onResume={entry => void dispatch({ type: 'resume', entry })}
              onRemove={entry => void dispatch({ type: 'ask-remove', entry })}
            />
          </div>
        )}
        <footer className="mt-auto flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-3.5 py-3 max-[600px]:px-3">
          <div className="flex min-w-0 grow basis-24 flex-wrap items-center gap-x-2 gap-y-1 wrap-anywhere">
            {delta !== 0 ? (
              <LibrarySizeChange delta={delta} title={group.title} note={delta > 0 ? 'if upgraded' : undefined} />
            ) : (
              <span className="text-xs text-muted-dim">
                {seasonCount} {seasonCount === 1 ? 'season' : 'seasons'}
              </span>
            )}
            {group.seasons.some(season => (season.missing_episode_count || 0) > 0) && (
              <span className="text-xs text-warn">
                {group.seasons.reduce((sum, season) => sum + (season.missing_episode_count || 0), 0)} episodes missing
              </span>
            )}
          </div>
          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
            {group.arr_url ? (
              <a
                className={cx(
                  'library-card-source touch-target shrink-0 rounded-lg transition-colors hover:bg-panel-raised',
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
                  'library-card-source shrink-0 rounded-lg',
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
            <button
              className="touch-target inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-semibold text-accent-bright transition-colors hover:bg-accent/10"
              type="button"
              aria-label={`Details for ${group.title}`}
              onClick={handleOpenDetails}
              {...preloadOnIntent(preloadDetails)}
            >
              Details <Icon name="chevron-right" size={15} />
            </button>
          </div>
        </footer>
      </article>
      <ErrorBoundary
        resetKey={detailsOpen}
        onError={error => {
          closing.current = false
          setDetailsVisible(false)
          setDetailsOpen(false)
          if (!showChunkFailure(toast, error))
            toast.show(`Details for ${group.title} could not be shown. Try opening them again.`, 'error')
        }}
      >
        {detailsOpen && (
          <TitleDetails
            group={group}
            titleId={titleId}
            visible={detailsVisible}
            closeRef={closeRef}
            onClose={requestClose}
            seasonStatuses={seasonStatuses}
            delta={delta}
            unseenChanges={unseenChanges}
            reviewingChanges={reviewingChanges}
            onReviewChanges={onReviewChanges}
            details={view.details}
            initialSeasonIndex={initialSeason}
            dispatch={dispatch}
            ruleBusy={ruleBusy}
            onToggleExclusion={handleToggleIgnored}
            onCorrectMatch={openMapping}
          />
        )}
      </ErrorBoundary>
      {/* The dialogs mount only while open, so a closed card keeps none of them. */}
      {removeTarget && (
        <ConfirmDialog
          open
          title={
            removeTarget.phase === 'acceptance_unknown'
              ? 'Stop tracking this download?'
              : `Remove download from ${clientName(removeTarget.client)}?`
          }
          description={
            removeTarget.phase === 'acceptance_unknown'
              ? `${clientName(removeTarget.client)} never confirmed this download. SeaDex Companion forgets it without changing anything in ${clientName(removeTarget.client)}. Check ${clientName(removeTarget.client)} first: if the download is there, it keeps running and this release should not be sent again.`
              : `The download will be removed from ${clientName(removeTarget.client)}. Its downloaded files are kept unless you choose to delete them below.`
          }
          confirmLabel={
            removeTarget.phase === 'acceptance_unknown'
              ? 'Stop tracking'
              : `Remove from ${clientName(removeTarget.client)}`
          }
          dangerous
          onConfirm={async () => {
            await dispatch({ type: 'remove', entry: removeTarget, deleteFiles })
          }}
          onClose={() => {
            setRemoveTarget(null)
            setDeleteFiles(false)
          }}
        >
          {removeTarget.capabilities.remove_files && (
            <label className="mb-5 flex cursor-pointer items-center gap-3 rounded-xl border border-bad/25 bg-bad/7 p-3 text-sm text-ink">
              <input
                type="checkbox"
                className="size-4 accent-bad"
                checked={deleteFiles}
                onChange={event => setDeleteFiles(event.target.checked)}
              />
              <span>
                <span className="block font-bold text-bad">Also delete downloaded files</span>
                <span className="mt-0.5 block text-xs text-muted">This cannot be undone.</span>
              </span>
            </label>
          )}
        </ConfirmDialog>
      )}
      {mappingOpen && (
        <MappingDialog
          open
          title={group.title}
          season={mappingSeason?.season || undefined}
          currentAniListId={mappingSeason ? mappingSeason.anilist_id : group.anilist_id}
          currentAniListIds={mappingSeason ? seasonAnilistIds(mappingSeason) : undefined}
          hasOverride={
            mappingSeason
              ? Boolean(mappingSeason.season_mapping_override)
              : group.seasons.some(season => season.mapping_override)
          }
          onApply={applyMapping}
          onClose={() => setMappingOpen(false)}
        />
      )}
    </>
  )
}

export default memo(Card)
