import { Suspense, useLayoutEffect, useRef, type RefObject } from 'react'
import { type GroupedCard } from '../types'
import { detailsSeasonName } from '../utils'
import { displayDateTimeMinutes } from '../datetime'
import { buttonBase, cx } from '../styles'
import Icon, { type IconName } from './Icons'
import Modal from './Modal'
import { DetailsSeason, MappingDialog } from '../deferred-parts'
import { preloadOnIntent } from '../deferred'
import { PRECISE_ICONS } from './DetailsReading'
import { type groupReleaseChanges, presentReleaseChange } from '../release-changes'
import ReleaseChangeLine from './ReleaseChangeLine'
import type { CardSnapshot, Dispatch } from '../release-actions'
import type { TitleSummary, TitleWalk } from '../title-summary'
import { useResultsEdits } from '../useResultsEdits'

export const POSTER_WIDTH = 230
export const POSTER_HEIGHT = 345

const WALK_ICONS: Record<TitleWalk['kind'], IconName> = {
  review: 'refresh',
  upgrade: 'arrow-up',
  partial: PRECISE_ICONS.partial,
  incomplete: PRECISE_ICONS.incomplete,
}

const detailsSectionId = (titleId: string, index: number) => `${titleId}-season-${index}`

function jumpToDetails(id: string, landing?: string) {
  const section = document.getElementById(id)
  const body = section?.closest<HTMLElement>('.anime-details-body')
  if (!section || !body) return
  let target: HTMLElement = section
  let ancestor: HTMLElement | null = section
  while (ancestor && ancestor !== body) {
    if (ancestor instanceof HTMLDetailsElement) ancestor.open = true
    ancestor = ancestor.parentElement
  }
  const disclosure = section.querySelector<HTMLDetailsElement>(':scope > .details-season-disclosure')
  if (disclosure) disclosure.open = true
  for (const cour of section.querySelectorAll<HTMLDetailsElement>('.details-cour[data-needs-action]')) cour.open = true
  const row = landing ? section.querySelector(landing)?.closest<HTMLElement>('.release-row') : null
  if (row) {
    for (let parent = row.parentElement; parent && parent !== body; parent = parent.parentElement)
      if (parent instanceof HTMLDetailsElement) parent.open = true
    target = row
  }
  window.requestAnimationFrame(() =>
    landOn(body, target, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'),
  )
}

function landOn(body: HTMLElement, target: HTMLElement, behavior: ScrollBehavior) {
  const top = body.scrollTop + target.getBoundingClientRect().top - body.getBoundingClientRect().top
  body.scrollTo({ top, behavior })
  target.focus({ preventScroll: true })
  target.classList.remove('details-landing')
  // oxlint-disable-next-line typescript/no-meaningless-void-operator -- the read is the side effect.
  void target.offsetWidth
  target.classList.add('details-landing')
  target.addEventListener('animationend', () => target.classList.remove('details-landing'), { once: true })
}

interface Props {
  group: GroupedCard
  titleId: string
  visible: boolean
  closeRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
  summary: TitleSummary
  unseenChanges: ReturnType<typeof groupReleaseChanges>
  details: CardSnapshot['details']
  initialSeasonIndex: number | null
  dispatch: Dispatch
}

export default function TitleDetails({
  group,
  titleId,
  visible,
  closeRef,
  onClose,
  summary,
  unseenChanges,
  details,
  initialSeasonIndex,
  dispatch,
}: Props) {
  const [markingReviewed, sendEdit] = useResultsEdits(edits => edits.markingReviewed)
  const seasonCount = group.seasons.length
  const { overview, facts, walk } = summary
  const sectionId = (index: number) => detailsSectionId(titleId, index)
  const manualMatch = group.seasons.some(season => season.mapping_override)
  const changeIds = unseenChanges.map(({ change }) => change.id)
  const bodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const section = initialSeasonIndex === null ? null : document.getElementById(sectionId(initialSeasonIndex))
    if (section && bodyRef.current) landOn(bodyRef.current, section, 'auto')
  }, [])
  const titleLink =
    'touch-target inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-semibold text-accent-bright hover:bg-panel-raised hover:no-underline'

  return (
    <Modal open labelledBy={titleId} onClose={onClose} ownBackdrop className="overflow-clip p-0">
      <div className={cx('details-backdrop absolute inset-0 bg-black/65', visible && 'details-backdrop-visible')} />
      <div
        className={cx(
          'anime-details-frame absolute inset-0 flex items-center justify-center transition-opacity duration-200 ease-out',
          visible ? 'opacity-100' : 'opacity-0',
        )}
        onMouseDown={event => {
          if (event.target === event.currentTarget) onClose()
        }}
      >
        <aside className="anime-details-panel flex min-h-0 min-w-0 w-full flex-col overflow-hidden rounded-2xl bg-canvas shadow-[0_24px_60px_rgba(0,0,0,.45)]">
          <div
            className={cx(
              'anime-details-hero relative shrink-0 border-b border-line',
              group.banner && 'anime-details-hero-art',
            )}
          >
            {group.banner && (
              <div
                className="anime-details-banner pointer-events-none absolute inset-0 bg-panel bg-cover bg-center"
                style={{ backgroundImage: `url('${group.banner}')` }}
                aria-hidden="true"
              />
            )}
            <header className="anime-details-header relative flex items-start">
              {group.image && (
                <img
                  src={group.image}
                  alt=""
                  width={POSTER_WIDTH}
                  height={POSTER_HEIGHT}
                  decoding="async"
                  className="anime-details-cover"
                />
              )}
              <div className="min-w-0 flex-1">
                <h2
                  id={titleId}
                  className="m-0 text-2xl leading-tight font-extrabold tracking-tight wrap-anywhere max-[600px]:text-xl"
                >
                  {group.title}
                </h2>
                <p className="mt-1 mb-0 text-xs text-muted wrap-anywhere">
                  {group.source} · {seasonCount}{' '}
                  {group.arr === 'Radarr'
                    ? seasonCount === 1
                      ? 'movie'
                      : 'movies'
                    : seasonCount === 1
                      ? 'season'
                      : 'seasons'}
                </p>
                <nav className="anime-details-links" aria-label="Anime links">
                  {group.arr_url && (
                    <a className={titleLink} href={group.arr_url} target="_blank" rel="noopener">
                      <Icon name="server" size={14} />
                      Open in {group.source}
                      <span className="sr-only"> (new tab)</span>
                    </a>
                  )}
                  {typeof group.anilist_id === 'number' && (
                    <a
                      className={titleLink}
                      href={`https://anilist.co/anime/${group.anilist_id}`}
                      target="_blank"
                      rel="noopener"
                    >
                      AniList
                      <Icon name="chevron-right" size={14} />
                      <span className="sr-only"> (new tab)</span>
                    </a>
                  )}
                  <button
                    type="button"
                    className={cx(
                      titleLink,
                      'cursor-pointer text-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-60',
                    )}
                    onClick={() => void sendEdit({ type: 'correct-match', card: group.key, season: null })}
                    {...preloadOnIntent(MappingDialog.preload)}
                    disabled={!group.seasons[0]?.library_key}
                    aria-describedby={!group.seasons[0]?.library_key ? `${titleId}-match-hint` : undefined}
                  >
                    <Icon name="refresh" size={14} />
                    {manualMatch ? 'Change manual match' : 'Correct match'}
                  </button>
                  {manualMatch && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-line-strong bg-panel-raised px-2 py-0.5 text-xs font-semibold text-ink">
                      Manual match
                    </span>
                  )}
                  {!group.seasons[0]?.library_key && (
                    <span id={`${titleId}-match-hint`} className="basis-full text-xs text-muted">
                      Run a new scan to enable manual matching.
                    </span>
                  )}
                </nav>
              </div>
              <button
                ref={closeRef}
                type="button"
                className="anime-details-close grid shrink-0 cursor-pointer place-items-center rounded-control border border-line-strong bg-panel text-ink hover:bg-panel-raised"
                onClick={onClose}
                aria-label="Close details"
              >
                <Icon name="close" />
              </button>
            </header>
          </div>
          <div
            ref={bodyRef}
            className="anime-details-body app-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
          >
            <div className="anime-details-content">
              <section className="details-verdict" data-quality={overview.kind} aria-label="Release quality summary">
                <Icon name={PRECISE_ICONS[overview.kind]} size={20} className="details-verdict-icon shrink-0" />
                <div className="details-verdict-copy min-w-0">
                  <h3 className="m-0 text-base font-extrabold tracking-tight wrap-anywhere">{overview.title}</h3>
                  {facts && <p className="details-verdict-facts m-0 text-xs wrap-anywhere">{facts}</p>}
                </div>
                {walk && (
                  <div className="details-index">
                    <button
                      type="button"
                      className={cx(
                        buttonBase,
                        'min-h-11 border-accent/40 bg-accent/10 px-3 text-xs text-accent-bright hover:bg-accent/16',
                      )}
                      onClick={() =>
                        jumpToDetails(
                          sectionId(walk.targets[0]),
                          walk.landing === 'recommended' ? '[data-recommended]' : undefined,
                        )
                      }
                    >
                      <Icon name={WALK_ICONS[walk.kind]} size={15} />
                      {walk.label}
                    </button>
                  </div>
                )}
              </section>
              {unseenChanges.length > 0 && (
                <details className="details-changes" aria-label="What changed">
                  <summary className="touch-target flex cursor-pointer list-none items-center gap-1.5 py-2 text-sm font-semibold text-accent-bright">
                    <Icon name="chevron-right" size={15} className="disclosure-chevron" />
                    What changed ({unseenChanges.length})
                  </summary>
                  <section className="pt-1 pb-2">
                    <ul className="m-0 list-none divide-y divide-line p-0">
                      {unseenChanges.map(({ season, change }) => (
                        <li key={change.id} className="min-w-0 py-2 first:pt-0 last:pb-0">
                          <ReleaseChangeLine
                            detail={presentReleaseChange(change)}
                            context={detailsSeasonName(season)}
                          />
                          <time className="block text-xs text-muted" dateTime={change.detected_at}>
                            Detected {displayDateTimeMinutes(change.detected_at)}
                          </time>
                        </li>
                      ))}
                    </ul>
                    <button
                      type="button"
                      className={cx(
                        buttonBase,
                        'mt-3 min-h-11 border-line bg-panel px-3 text-xs text-accent-bright hover:bg-panel-raised',
                      )}
                      disabled={markingReviewed}
                      onClick={() => void sendEdit({ type: 'mark-reviewed', ids: changeIds })}
                    >
                      <Icon name="check" size={15} />
                      {markingReviewed ? 'Marking reviewed…' : 'Mark reviewed'}
                    </button>
                  </section>
                </details>
              )}
              <Suspense
                fallback={
                  <p className="py-8 text-center text-sm text-muted" role="status">
                    Loading…
                  </p>
                }
              >
                {group.seasons.map((season, index) => {
                  const seasonView = details?.seasons[season.key]
                  if (!seasonView) return null
                  return (
                    <DetailsSeason
                      key={season.key}
                      sectionId={sectionId(index)}
                      defaultOpen={summary.openSeasons.includes(index) || index === initialSeasonIndex}
                      r={season}
                      view={seasonView}
                      dispatch={dispatch}
                    />
                  )
                })}
              </Suspense>
            </div>
          </div>
        </aside>
      </div>
    </Modal>
  )
}
