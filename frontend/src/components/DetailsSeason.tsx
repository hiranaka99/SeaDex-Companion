import { memo, useEffect, useId, useRef, useState } from 'react'
import type { IgnoreKind } from '../../../shared/contracts'
import { IGNORE_KIND_LABELS, ignoreKindOf } from '../../../shared/ignore-kinds'
import type { ResultItem } from '../types'
import { buttonBase, cx } from '../styles'
import type { Dispatch, SeasonView } from '../release-actions'
import type { IgnoreRule, PartReleases, SummaryLink } from '../season-summary'
import { cardKey } from '../../../shared/ids'
import { useResultsEdits } from '../useResultsEdits'
import Icon from './Icons'
import DetailsReading, { PRECISE_ICONS, PRECISE_TONES } from './DetailsReading'
import ReleaseDetails from './ReleaseDetails'
import LazyDetails from './LazyDetails'

function RecommendationNotes({ notes }: { notes: string | null }) {
  if (!notes) return null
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

function SummaryLinkAnchor({ link }: { link: SummaryLink }) {
  return (
    <a
      href={link.href}
      target="_blank"
      rel="noopener"
      className="touch-target inline-flex min-h-11 items-center gap-1 text-xs font-semibold text-accent-bright"
      aria-label={link.label}
    >
      {link.text}
      <Icon name="chevron-right" size={14} />
    </a>
  )
}

/** What an ignore of this kind reads as, in the season's and part's notes. */
const ignoredNote = (kind: IgnoreKind | null) => IGNORE_KIND_LABELS[ignoreKindOf(kind)].note

/** The two kinds of ignore, in the order the control offers them. */
const IGNORE_CHOICES: readonly IgnoreKind[] = ['until_targets_change', 'always']

/**
 * The ignore control of a season or a part: a button naming the ignore that is set, or offering one, which opens its
 * choices: either kind of ignore (the kind set already shown as chosen) and, once ignored, Restore. Choosing one closes
 * the choices and gives focus back to the button.
 */
function IgnoreControl({
  name,
  rule,
  busy,
  describedBy,
  onChoose,
}: {
  name: string
  rule: IgnoreRule
  busy: boolean
  describedBy?: string
  onChoose: (kind: IgnoreKind | null) => void
}) {
  const [open, setOpen] = useState(false)
  const choicesId = useId()
  const noTargetId = useId()
  const toggle = useRef<HTMLButtonElement>(null)
  const choose = (kind: IgnoreKind | null) => {
    setOpen(false)
    toggle.current?.focus()
    onChoose(kind)
  }
  const choiceClass = cx(
    buttonBase,
    'min-h-11 min-w-0 max-w-full border-transparent bg-transparent px-3 text-xs text-muted hover:bg-panel-raised hover:text-ink aria-pressed:text-warn',
  )
  return (
    <>
      <button
        ref={toggle}
        type="button"
        className={cx(
          buttonBase,
          'min-h-11 min-w-0 max-w-full px-3 text-xs',
          rule.ignored
            ? 'border-warn/40 bg-warn/10 text-warn'
            : 'border-transparent bg-transparent text-muted hover:bg-panel-raised hover:text-ink',
        )}
        aria-expanded={open}
        aria-controls={choicesId}
        aria-describedby={describedBy}
        disabled={Boolean(rule.blocked) || busy}
        onClick={() => setOpen(!open)}
      >
        <Icon name="ban" size={15} />
        {rule.ignored ? `${name} ${IGNORE_KIND_LABELS[ignoreKindOf(rule.kind)].ignored}` : `Ignore ${name}`}
        <Icon name="chevron-right" size={14} className={cx('transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <span id={choicesId} role="group" aria-label={`Ignore ${name}`} className="contents">
          {IGNORE_CHOICES.map(kind => {
            const unavailable = kind === 'until_targets_change' && !rule.waitable
            return (
              <button
                key={kind}
                type="button"
                className={choiceClass}
                aria-pressed={rule.kind === kind}
                aria-describedby={unavailable ? noTargetId : undefined}
                disabled={busy || unavailable || rule.kind === kind}
                onClick={() => choose(kind)}
              >
                {IGNORE_KIND_LABELS[kind].choice}
              </button>
            )
          })}
          {rule.ignored && (
            <button type="button" className={choiceClass} disabled={busy} onClick={() => choose(null)}>
              Restore
            </button>
          )}
          {!rule.waitable && (
            <span id={noTargetId} className="text-xs text-muted">
              SeaDex lists no target here to wait on a change of.
            </span>
          )}
        </span>
      )}
    </>
  )
}

interface Props {
  sectionId: string
  r: ResultItem
  /** The season's summary, availability state and each release row, from the card's release actions. */
  view: SeasonView
  /** Stable, so a season whose view did not change skips the render. */
  dispatch: Dispatch
  /**
   * Starts expanded, its contents mounted on the first frame: the only season of a title, or one that needs a decision.
   * Later changes never collapse it. A collapsed season mounts its contents only once it opens.
   */
  defaultOpen: boolean
}

/**
 * One season of a title's Release details. Memoized: the card's release actions keep a season's view while nothing it
 * shows changed, so a Torrent/Usenet pick or a live update of another season does not render this one again. Its
 * ignore rules and match corrections are commands to the library's results edits, which it renders again for only
 * when an ignore rule starts or stops being on its way.
 */
export default memo(function DetailsSeason({ sectionId, r, view, dispatch, defaultOpen }: Props) {
  // Every rule and match control waits while an ignore rule is on its way.
  const [ruleBusy, sendEdit] = useResultsEdits(edits => edits.ignoring !== null)
  const [initiallyOpen] = useState(defaultOpen)
  const { summary } = view
  const { split, name: seasonName, reading: precise, match } = summary
  // Download activity opens the season and the parts holding its releases, mounting them if they never were.
  const activeReleases = view.activeReleases.join(',')
  const active = new Set(view.activeReleases)
  // An open season's Usenet availability is observed; one that starts open may never fire a toggle event.
  useEffect(() => {
    if (initiallyOpen) void dispatch({ type: 'season', key: r.key, open: true })
  }, [])

  const exclusion = (rule: IgnoreRule, part = '') => {
    const blockedReason = rule.blocked
    return (
      <span
        className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2"
        data-ignore-control={part || 'season'}
      >
        {/* The visible label names its scope, since a split season shows one of these for the season and every cour. */}
        <IgnoreControl
          name={part || seasonName}
          rule={rule}
          busy={ruleBusy}
          describedBy={blockedReason ? `${sectionId}-rule-${part || 'season'}` : undefined}
          onChoose={kind =>
            void sendEdit({ type: 'ignore', season: r, part, ignored: kind !== null, ...(kind ? { kind } : {}) })
          }
        />
        {blockedReason && (
          <span id={`${sectionId}-rule-${part || 'season'}`} className="text-xs text-muted">
            {blockedReason}
          </span>
        )}
      </span>
    )
  }

  const renderReleases = (releases: PartReleases) => (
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
              {summary.ownedByPart ? (
                <span className="details-current-release">
                  Your releases:
                  <span className="details-owned-cours">
                    {summary.namedParts.map(part => {
                      const status = part.reading
                      const owned = part.holders.join(', ') || 'None found'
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
              {summary.mismatched.length > 0 && (
                <span className="details-summary-note text-warn">
                  Your {summary.mismatched.join(', ')} files differ from the listed release
                </span>
              )}
              {view.manualOnly.season && manualNote}
              {r.season_mapping_override && (
                <span className="details-summary-note text-muted">Manual season match</span>
              )}
              {summary.rule.ignored && (
                <span className="details-summary-note text-warn">{ignoredNote(summary.rule.kind)}</span>
              )}
              {summary.ignoredParts.length > 0 && (
                <span className="details-summary-note text-warn">Ignored: {summary.ignoredParts.join(', ')}</span>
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
          {match.review && (
            <div className="details-review-prompt">
              <p className="m-0 text-sm text-ink">{match.review.text}</p>
              <p className="mt-1 mb-0 text-xs text-muted">
                Choose the right AniList entry and the library rescans with it.
              </p>
              <button
                type="button"
                className={cx(
                  buttonBase,
                  'mt-3 min-h-11 border-transparent bg-accent px-3 text-xs text-on-accent enabled:hover:bg-accent-bright',
                )}
                disabled={Boolean(match.blocked) || ruleBusy}
                onClick={() =>
                  void sendEdit({ type: 'correct-match', card: cardKey(r), season: match.season ? r : null })
                }
                aria-label={match.review.label}
              >
                <Icon name="search" size={15} />
                {match.review.label}
              </button>
              {match.blocked && <p className="mt-2 mb-0 text-xs text-muted">{match.blocked}</p>}
            </div>
          )}
          {summary.unavailable && <p className="mb-3 text-sm text-muted">{summary.unavailable}</p>}
          <RecommendationNotes notes={summary.notes} />
          {summary.unscopedFiles && (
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
          {summary.noDetails && (
            <p className="mb-3 text-sm text-muted">
              No release details are available. Run a new library scan to refresh this title.
            </p>
          )}
          {summary.releases.length > 0 && <div key="season">{renderReleases(summary.releases)}</div>}
          {summary.namedParts.map((part, partIndex) => {
            const { reading: partStatus, needsAction, unavailable } = part
            const partManual = Boolean(view.manualOnly.byPart[part.key])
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
                    {(part.ignored || partManual) && (
                      <span className="details-summary-body">
                        {partManual && manualNote}
                        {part.ignored && (
                          <span className="details-summary-note text-warn">{ignoredNote(part.rule.kind)}</span>
                        )}
                      </span>
                    )}
                    <Icon name="chevron-right" size={16} className="disclosure-chevron text-muted" />
                  </summary>
                }
              >
                <div className="details-cour-content">
                  {unavailable && <p className="mb-3 text-sm text-muted wrap-anywhere">{unavailable}</p>}
                  {part.noDetails && (
                    <p className="mb-3 text-sm text-muted">No release details are available for this cour.</p>
                  )}
                  <RecommendationNotes notes={part.notes} />
                  {renderReleases(part.releases)}
                  <div className="details-secondary-actions" aria-label={`${part.name} options`} role="group">
                    {part.link && <SummaryLinkAnchor link={part.link} />}
                    {exclusion(part.rule, part.key)}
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
            {summary.links.map(link => (
              <SummaryLinkAnchor key={link.href} link={link} />
            ))}
            {match.correct && (
              <button
                type="button"
                className={cx(
                  buttonBase,
                  'min-h-11 border-transparent bg-transparent px-3 text-xs text-muted hover:bg-panel-raised hover:text-ink',
                )}
                disabled={Boolean(match.blocked) || ruleBusy}
                onClick={() => void sendEdit({ type: 'correct-match', card: cardKey(r), season: r })}
                aria-label={match.correct.label}
              >
                <Icon name="refresh" size={15} />
                {match.correct.text}
              </button>
            )}
            {exclusion(summary.rule)}
          </div>
        </div>
      </LazyDetails>
    </section>
  )
})
