import { memo, useEffect, useState } from 'react'
import { mismatchedGroups } from '../../../shared/release-ownership'
import type { ResultItem } from '../types'
import { seasonUnavailableText, unavailableText, type ReleasePart } from '../release-status'
import { buttonBase, cx } from '../styles'
import type { Dispatch, SeasonView } from '../release-actions'
import Icon from './Icons'
import DetailsReading, { PRECISE_ICONS, PRECISE_TONES } from './DetailsReading'
import ReleaseDetails from './ReleaseDetails'
import LazyDetails from './LazyDetails'
import { detailsSeasonName } from '../utils'

import { seasonParts } from '../../../shared/season-parts'
import { partStatus, seasonStatus } from '../../../shared/season-status'

function RecommendationNotes({ notes }: { notes?: string | null }) {
  if (!notes || notes === '-') return null
  return (
    <details className="release-notes">
      <summary className="touch-target flex cursor-pointer list-none items-center gap-1.5 py-2 text-xs font-semibold text-accent-bright">
        <Icon name="chevron-right" size={14} className="disclosure-chevron" />
        Why these releases?
      </summary>
      <div className="max-w-[70ch] pb-3 whitespace-pre-line text-sm leading-relaxed text-muted wrap-anywhere">
        {notes}
      </div>
    </details>
  )
}

function CurrentRelease({ groups, unscoped = false }: { groups: string[]; unscoped?: boolean }) {
  return (
    <span className="details-current-release details-clamp" title={groups.join(', ') || undefined}>
      <span>{unscoped ? 'Season files: ' : 'Your release: '}</span>
      <strong>{groups.length ? groups.join(', ') : 'None found'}</strong>
      {unscoped && <span> · cour ownership unconfirmed</span>}
    </span>
  )
}

interface Props {
  sectionId: string
  r: ResultItem
  /** The season's availability state and each release row, from the card's release actions. */
  view: SeasonView
  dispatch: Dispatch
  ruleBusy: string
  /** Stable, like every callback here, so a season whose view did not change skips the render. */
  onToggleExclusion: (season: ResultItem, part: string, excluded: boolean) => void
  /** Opens manual matching for this season, or for the whole title when given none. */
  onCorrectMatch: (season: ResultItem | null) => void
  /**
   * Starts expanded, its contents mounted on the first frame: the only season of a title, or one that needs a decision.
   * Later changes never collapse it. A collapsed season mounts its contents only once it opens.
   */
  defaultOpen: boolean
}

/**
 * One season of a title's Release details. Memoized: the card's release actions keep a season's view while nothing it
 * shows changed, so a Torrent/Usenet pick or a live update of another season does not render this one again.
 */
export default memo(function DetailsSeason({
  sectionId,
  r,
  view,
  dispatch,
  ruleBusy,
  onToggleExclusion,
  onCorrectMatch,
  defaultOpen,
}: Props) {
  const [initiallyOpen] = useState(defaultOpen)
  const parts = seasonParts(r)
  const namedParts = parts.filter(part => part.key)
  // The unnamed part is the whole season where it has no cours.
  const unnamed = parts.find(part => !part.key)
  const split = namedParts.length > 0
  const seasonName = detailsSeasonName(r)
  const seasonReading = seasonStatus(r)
  const precise = seasonReading.precise
  const ignored = Boolean(r.excluded)
  const mismatched = mismatchedGroups(r)
  // A season of a matched title is matched on its own; anything else needs the title's match.
  const seasonMatch = r.arr === 'Sonarr' && !!r.season && r.group_id !== null
  // Results without a link per part name only the season's.
  const seadexUrl = parts.some(part => part.url) ? unnamed?.url : r.url || undefined
  // Why SeaDex offers a season without cours nothing.
  const seasonUnavailable = seasonUnavailableText(r)
  // Parts are ignored only where they have releases for bulk downloads to leave out.
  const ignoredParts = parts.filter(part => part.ignored && part.releases.length > 0).map(part => part.name)
  // Download activity opens the season and the parts holding its releases, mounting them if they never were.
  const activeReleases = view.activeReleases.join(',')
  const active = new Set(view.activeReleases)
  // An open season's Usenet availability is observed; one that starts open may never fire a toggle event.
  useEffect(() => {
    if (initiallyOpen) void dispatch({ type: 'season', key: r.key, open: true })
  }, [])

  const exclusion = (part = '') => {
    const excluded = ignored || Boolean(part && parts.find(found => found.key === part)?.ignored)
    const name = part || seasonName
    const blockedReason =
      part && ignored
        ? 'Restore the season to change individual cour rules.'
        : !r.library_key
          ? 'Run a new scan to enable season rules.'
          : ''
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2">
        <button
          type="button"
          className={cx(
            buttonBase,
            'min-h-11 min-w-0 max-w-full px-3 text-xs',
            excluded
              ? 'border-warn/40 bg-warn/10 text-warn'
              : 'border-transparent bg-transparent text-muted hover:bg-panel-raised hover:text-ink',
          )}
          // A toggle keeps one name; its pressed state says whether the rule is on. The visible label names its scope,
          // since a split season shows one of these for the season and one for every cour.
          aria-pressed={excluded}
          aria-label={`Ignore ${name} for bulk downloads and notifications`}
          aria-describedby={blockedReason ? `${sectionId}-rule-${part || 'season'}` : undefined}
          disabled={!r.library_key || Boolean(ruleBusy) || Boolean(part && ignored)}
          onClick={() => onToggleExclusion(r, part, !excluded)}
        >
          <Icon name="ban" size={15} />
          {excluded ? `${name} ignored for bulk` : `Ignore ${name} for bulk`}
        </button>
        {blockedReason && (
          <span id={`${sectionId}-rule-${part || 'season'}`} className="text-xs text-muted">
            {blockedReason}
          </span>
        )}
      </span>
    )
  }

  const renderReleases = (releases: ReleasePart['releases']) => (
    <div className="flex min-w-0 flex-col gap-3">
      {releases.map(({ release, index }) => (
        <div key={view.rows[index].identity} data-release-index={index}>
          <ReleaseDetails result={r} release={release} row={view.rows[index]} dispatch={dispatch} />
        </div>
      ))}
    </div>
  )

  // An upgrade that only exists on a private tracker: nothing here can send it, so the status says so up front instead
  // of promising a download the release row cannot start.
  const manualNote = <span className="details-summary-note text-muted">Manual download only · no public magnet</span>
  const ownershipId = `${sectionId}-ownership`
  const matchLabel = seasonMatch
    ? `${r.season_mapping_override ? 'Change' : 'Correct'} Season ${r.season} match`
    : 'Choose AniList match'
  const partStatuses = new Map(namedParts.map(part => [part.key, partStatus(r, part).precise]))
  const seasonLinks = [
    ...(seadexUrl ? [seadexUrl] : []).map(url => (
      <a
        key={url}
        href={url}
        target="_blank"
        rel="noopener"
        className="touch-target inline-flex min-h-11 items-center gap-1 text-xs font-semibold text-accent-bright"
        aria-label={`Open ${seasonName} on SeaDex (new tab)`}
      >
        SeaDex
        <Icon name="chevron-right" size={14} />
      </a>
    )),
    ...(r.arr === 'Sonarr' && !!r.season && r.anilist_id
      ? [
          <a
            key="anilist"
            href={`https://anilist.co/anime/${r.anilist_id}`}
            target="_blank"
            rel="noopener"
            className="touch-target inline-flex min-h-11 items-center gap-1 text-xs font-semibold text-accent-bright"
            aria-label={`Season ${r.season} on AniList (new tab)`}
          >
            Season {r.season} on AniList
            <Icon name="chevron-right" size={14} />
          </a>,
        ]
      : []),
  ]

  return (
    <section
      id={sectionId}
      tabIndex={-1}
      className="details-season min-w-0"
      aria-label={seasonName}
      data-needs-review={precise.kind === 'review' || undefined}
    >
      <LazyDetails
        className="details-season-disclosure"
        open={initiallyOpen || undefined}
        reveal={activeReleases}
        onToggle={event => {
          // A cour's or a release's own disclosure is not the season's.
          if (event.target !== event.currentTarget) return
          void dispatch({ type: 'season', key: r.key, open: event.currentTarget.open })
        }}
        summary={
          <summary
            className="details-summary cursor-pointer"
            // A short name for the control; the ownership lines are its description.
            aria-label={`${seasonName}: ${precise.label}`}
            aria-describedby={ownershipId}
          >
            <span className="details-summary-title">
              <span className="details-season-name">{seasonName}</span>
              <DetailsReading reading={precise} />
            </span>
            <span id={ownershipId} className="details-summary-body">
              {split && r.precise_part_ownership ? (
                <span className="details-current-release">
                  Your releases:
                  <span className="details-owned-cours">
                    {namedParts.map(part => {
                      const status = partStatuses.get(part.key)!
                      const owned = part.partialHolders.join(', ') || 'None found'
                      return (
                        <span key={part.key} className="details-owned-cour" title={`${part.name}: ${owned}`}>
                          <Icon
                            name={PRECISE_ICONS[status.kind]}
                            size={13}
                            className={cx('details-owned-cour-glyph', PRECISE_TONES[status.kind])}
                          />
                          <span className="sr-only">{status.label}, </span>
                          <span className="details-owned-cour-text">
                            {part.name}: <strong>{owned}</strong>
                          </span>
                        </span>
                      )
                    })}
                  </span>
                </span>
              ) : (
                <CurrentRelease groups={r.have} unscoped={split} />
              )}
              {(r.missing_episode_count || 0) > 0 && (
                <span className="details-summary-note text-warn">
                  {r.missing_episode_count} episode{r.missing_episode_count === 1 ? '' : 's'} missing
                </span>
              )}
              {mismatched.length > 0 && (
                <span className="details-summary-note text-warn">
                  Your {mismatched.join(', ')} files differ from the listed release
                </span>
              )}
              {view.manualOnly.season && manualNote}
              {r.season_mapping_override && (
                <span className="details-summary-note text-muted">Manual season match</span>
              )}
              {ignored && <span className="details-summary-note text-warn">Ignored for bulk</span>}
              {!ignored && ignoredParts.length > 0 && (
                <span className="details-summary-note text-warn">Ignored for bulk: {ignoredParts.join(', ')}</span>
              )}
              {activeReleases && (
                <span className="details-summary-note text-accent-bright">Download activity · expand for controls</span>
              )}
            </span>
            <Icon name="chevron-right" size={16} className="disclosure-chevron text-muted" />
          </summary>
        }
      >
        <div className="details-season-content">
          {view.availabilityError && (
            <p className="mb-3 text-xs text-warn wrap-anywhere" role="alert">
              Usenet refresh failed: {view.availabilityError}. Last-known results remain visible. Re-check the sources
              to try again.
            </p>
          )}
          {precise.kind === 'review' && (
            <div className="details-review-prompt">
              <p className="m-0 text-sm text-ink">
                {seasonMatch
                  ? `No AniList entry matched ${seasonName}, so its SeaDex releases cannot be checked.`
                  : 'No AniList entry matched this title, so its SeaDex releases cannot be checked.'}
              </p>
              <p className="mt-1 mb-0 text-xs text-muted">
                Choose the right AniList entry and the library rescans with it.
              </p>
              <button
                type="button"
                className={cx(
                  buttonBase,
                  'mt-3 min-h-11 border-transparent bg-accent px-3 text-xs text-on-accent enabled:hover:bg-accent-bright',
                )}
                disabled={!r.library_key || Boolean(ruleBusy)}
                onClick={() => onCorrectMatch(seasonMatch ? r : null)}
                aria-label={matchLabel}
              >
                <Icon name="search" size={15} />
                {matchLabel}
              </button>
              {!r.library_key && (
                <p className="mt-2 mb-0 text-xs text-muted">Run a new scan to enable manual matching.</p>
              )}
            </div>
          )}
          {!split && seasonUnavailable && <p className="mb-3 text-sm text-muted">{seasonUnavailable}</p>}
          {!split && <RecommendationNotes notes={r.notes} />}
          {split && !r.precise_part_ownership && r.have.length > 0 && (
            <p className="details-season-note mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
              <Icon name="info" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0">
                Your season files could not be matched to single cours, so no cour below is confirmed as owned. Check
                which episodes you have before downloading a cour.
              </span>
            </p>
          )}
          {view.sendable && (
            // Said once for the season instead of on every release row: every send checks the disk first.
            <p className="details-season-note mb-3 flex items-start gap-1.5 text-xs text-muted">
              <Icon name="hard-drive" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0">Free space is checked before anything here is sent.</span>
            </p>
          )}
          {!split &&
            !unnamed?.releases.length &&
            seasonReading.kind !== 'missing' &&
            seasonReading.kind !== 'review' && (
              <p className="mb-3 text-sm text-muted">
                No release details are available. Run a new library scan to refresh this title.
              </p>
            )}
          {!!unnamed?.releases.length && <div key="season">{renderReleases(unnamed.releases)}</div>}
          {namedParts.map((part, partIndex) => {
            const partStatus = partStatuses.get(part.key)!
            const needsAction = partStatus.kind === 'upgrade' || partStatus.kind === 'review'
            const partManual = Boolean(view.manualOnly.byPart[part.key])
            const partIgnored = part.ignored && !ignored
            const unavailable = unavailableText(r, part)
            return (
              <LazyDetails
                id={`${sectionId}-cour-${partIndex}`}
                key={part.key}
                className="details-cour"
                // A season that opens for a decision opens the cours holding it too, the same as "Review upgrade".
                open={(initiallyOpen && needsAction) || undefined}
                reveal={part.releases.some(({ index }) => active.has(index)) ? activeReleases : ''}
                aria-label={`${seasonName} · ${part.name}`}
                data-needs-action={needsAction || undefined}
                summary={
                  <summary className="details-summary cursor-pointer" aria-label={`${part.name}: ${partStatus.label}`}>
                    <span className="details-summary-title">
                      <span className="details-season-name">{part.name}</span>
                      <DetailsReading reading={partStatus} />
                    </span>
                    {/* The season summary above already names the files of every part. */}
                    {(partIgnored || partManual) && (
                      <span className="details-summary-body">
                        {partManual && manualNote}
                        {partIgnored && <span className="details-summary-note text-warn">Ignored for bulk</span>}
                      </span>
                    )}
                    <Icon name="chevron-right" size={16} className="disclosure-chevron text-muted" />
                  </summary>
                }
              >
                <div className="details-cour-content">
                  {unavailable && <p className="mb-3 text-sm text-muted wrap-anywhere">{unavailable}</p>}
                  {part.releases.length === 0 && !unavailable && (
                    <p className="mb-3 text-sm text-muted">No release details are available for this cour.</p>
                  )}
                  <RecommendationNotes notes={part.notes} />
                  {renderReleases(part.releases)}
                  <div className="details-secondary-actions" aria-label={`${part.name} options`} role="group">
                    {part.url && (
                      <a
                        href={part.url}
                        target="_blank"
                        rel="noopener"
                        className="touch-target inline-flex min-h-11 items-center gap-1 text-xs font-semibold text-accent-bright"
                        aria-label={`Open ${seasonName} ${part.name} on SeaDex (new tab)`}
                      >
                        SeaDex · {part.name}
                        <Icon name="chevron-right" size={14} />
                      </a>
                    )}
                    {exclusion(part.key)}
                  </div>
                </div>
              </LazyDetails>
            )
          })}
          <div
            className="details-secondary-actions details-season-actions"
            role="group"
            aria-label={`${seasonName} options`}
          >
            {seasonLinks}
            {r.arr === 'Sonarr' && !!r.season && precise.kind !== 'review' && (
              <button
                type="button"
                className={cx(
                  buttonBase,
                  'min-h-11 border-transparent bg-transparent px-3 text-xs text-muted hover:bg-panel-raised hover:text-ink',
                )}
                disabled={!r.library_key || Boolean(ruleBusy)}
                onClick={() => onCorrectMatch(r)}
                aria-label={`${r.season_mapping_override ? 'Change' : 'Correct'} Season ${r.season} match`}
              >
                <Icon name="refresh" size={15} />
                {r.season_mapping_override ? 'Change season match' : 'Correct season match'}
              </button>
            )}
            {exclusion()}
          </div>
        </div>
      </LazyDetails>
    </section>
  )
})
