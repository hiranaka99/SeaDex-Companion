import { Suspense, useLayoutEffect, useRef, type RefObject } from 'react'
import type { SeasonStatus } from '../../../shared/season-status'
import { type GroupedCard, type ResultItem } from '../types'
import { detailsSeasonName, formatBytes } from '../utils'
import { displayDateTimeMinutes } from '../datetime'
import { buttonBase, cx } from '../styles'
import Icon from './Icons'
import type { IconName as QualityIconName } from './Icons'
import Modal from './Modal'
import { DetailsSeason, MappingDialog } from '../deferred-parts'
import { preloadOnIntent } from '../deferred'
import { PRECISE_ICONS } from './DetailsReading'
import { releaseOverview } from '../release-status'
import { type groupReleaseChanges, presentReleaseChange } from '../release-changes'
import ReleaseChangeLine from './ReleaseChangeLine'
import type { CardSnapshot, Dispatch } from '../release-actions'

/** AniList's `large` cover size; the attributes reserve the 2:3 poster frame before the image arrives. */
export const POSTER_WIDTH = 230
export const POSTER_HEIGHT = 345

/** The id of a season's section in a title's Release details. */
const detailsSectionId = (titleId: string, index: number) => `${titleId}-season-${index}`

/** Opens and scrolls to a season; `landing` narrows the landing to the release row it matches inside that season. */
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
  // The cours that need a decision open too, so the jump lands on releases instead of more summaries.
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

/** Scrolls Details' body to `target` and moves focus there, marking where it landed. */
function landOn(body: HTMLElement, target: HTMLElement, behavior: ScrollBehavior) {
  const top = body.scrollTop + target.getBoundingClientRect().top - body.getBoundingClientRect().top
  body.scrollTo({ top, behavior })
  target.focus({ preventScroll: true })
  // A short tint marks where the jump landed, then fades instead of leaving a focus ring around the section.
  target.classList.remove('details-landing')
  // Reading offsetWidth forces a reflow so the animation restarts when the class is added again.
  // oxlint-disable-next-line typescript/no-meaningless-void-operator -- the read is the side effect.
  void target.offsetWidth
  target.classList.add('details-landing')
  target.addEventListener('animationend', () => target.classList.remove('details-landing'), { once: true })
}

interface Props {
  group: GroupedCard
  /** The card's id for the title heading, which season section ids start from. */
  titleId: string
  /** False while the details fade in or out. */
  visible: boolean
  closeRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
  /** The card's readings of its seasons, in season order. */
  seasonStatuses: SeasonStatus[]
  /** The card's library size change if its upgrades are taken. */
  delta: number
  unseenChanges: ReturnType<typeof groupReleaseChanges>
  reviewingChanges: boolean
  onReviewChanges: (ids: string[]) => Promise<void>
  details: CardSnapshot['details']
  /** The season a season badge opened Details on: it mounts expanded and is in view from the first frame. */
  initialSeasonIndex: number | null
  dispatch: Dispatch
  ruleBusy: string
  onToggleExclusion: (season: ResultItem, part: string, excluded: boolean) => void
  /** Opens manual matching for one season, or for the whole title when given none. */
  onCorrectMatch: (season: ResultItem | null) => void
}

/**
 * A title's Release details: the dialog a card opens, with the release overview, the facts behind it, the seasons
 * waiting on a decision and the title's links. A card mounts it only while open, so a closed card works none of them out.
 */
export default function TitleDetails({
  group,
  titleId,
  visible,
  closeRef,
  onClose,
  seasonStatuses,
  delta,
  unseenChanges,
  reviewingChanges,
  onReviewChanges,
  details,
  initialSeasonIndex,
  dispatch,
  ruleBusy,
  onToggleExclusion,
  onCorrectMatch,
}: Props) {
  const seasonCount = group.seasons.length
  const overview = releaseOverview(group.seasons, group.arr)
  const unit = group.arr === 'Radarr' ? 'movie' : 'season'
  const preciseReadings = seasonStatuses.map(status => status.precise)
  const indexesWhere = (keep: (index: number) => boolean) => group.seasons.map((_, index) => index).filter(keep)
  const reviewTargets = indexesWhere(index => preciseReadings[index].kind === 'review')
  const upgradeTargets = indexesWhere(
    index => seasonStatuses[index].upgradeAvailable && preciseReadings[index].kind !== 'review',
  )
  // The summary's button walks the seasons that explain it, in the order the summary names them.
  const action: { targets: number[]; label: string; icon: QualityIconName } | null = reviewTargets.length
    ? {
        targets: reviewTargets,
        label: reviewTargets.length === 1 ? 'Review match' : `Review ${reviewTargets.length} matches`,
        icon: 'refresh',
      }
    : upgradeTargets.length
      ? {
          targets: upgradeTargets,
          label: upgradeTargets.length === 1 ? 'Review upgrade' : `Review ${upgradeTargets.length} upgrades`,
          icon: 'arrow-up',
        }
      : overview.kind === 'partial' || overview.kind === 'incomplete'
        ? (() => {
            const targets = indexesWhere(index => preciseReadings[index].kind === overview.kind)
            if (!targets.length) return null
            return {
              targets,
              label:
                overview.kind === 'incomplete'
                  ? 'Show missing episodes'
                  : `Check ${targets.length === 1 ? unit : `${targets.length} ${unit}s`}`,
              icon: PRECISE_ICONS[overview.kind],
            }
          })()
        : null
  const sectionId = (index: number) => detailsSectionId(titleId, index)
  // A title's only season with an upgrade still gets a way in: past owned releases to the one worth sending.
  const singleUpgrade = seasonCount === 1 && upgradeTargets.length === 1 && reviewTargets.length === 0
  // Seasons waiting on a decision open with the modal, and so does a title's only season.
  const decisionTargets = new Set([...reviewTargets, ...upgradeTargets])
  const missingEpisodes = group.seasons.reduce((sum, season) => sum + (season.missing_episode_count || 0), 0)
  const verdictFacts = [
    delta > 0 && `+${formatBytes(delta)} if upgraded`,
    missingEpisodes > 0 && overview.kind !== 'incomplete' && `${missingEpisodes} episodes missing`,
    overview.kind === 'incomplete' && `${missingEpisodes} episode${missingEpisodes === 1 ? '' : 's'} missing`,
    overview.description,
  ]
    .filter(Boolean)
    .join(' · ')
  const manualMatch = group.seasons.some(season => season.mapping_override)
  const changeIds = unseenChanges.map(({ change }) => change.id)
  const bodyRef = useRef<HTMLDivElement>(null)
  // Before the first paint, with the dialog already shown by its own layout effect, so there is no jump to watch.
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
                    onClick={() => onCorrectMatch(null)}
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
                  {verdictFacts && <p className="details-verdict-facts m-0 text-xs wrap-anywhere">{verdictFacts}</p>}
                </div>
                {/* A title's only season already opens below the summary; its jump lands on the release to send. */}
                {action && (seasonCount > 1 || singleUpgrade) && (
                  <div className="details-index">
                    <button
                      type="button"
                      className={cx(
                        buttonBase,
                        'min-h-11 border-accent/40 bg-accent/10 px-3 text-xs text-accent-bright hover:bg-accent/16',
                      )}
                      onClick={() =>
                        singleUpgrade
                          ? jumpToDetails(sectionId(0), '[data-recommended]')
                          : jumpToDetails(sectionId(action.targets[0]))
                      }
                    >
                      <Icon name={action.icon} size={15} />
                      {action.label}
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
                      disabled={reviewingChanges}
                      onClick={() => void onReviewChanges(changeIds)}
                    >
                      <Icon name="check" size={15} />
                      {reviewingChanges ? 'Marking reviewed…' : 'Mark reviewed'}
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
                      defaultOpen={seasonCount === 1 || decisionTargets.has(index) || index === initialSeasonIndex}
                      r={season}
                      view={seasonView}
                      dispatch={dispatch}
                      ruleBusy={ruleBusy}
                      onToggleExclusion={(part, excluded) => onToggleExclusion(season, part, excluded)}
                      onCorrectMatch={() => onCorrectMatch(season)}
                      onCorrectTitleMatch={() => onCorrectMatch(null)}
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
