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
import SeasonComparison from './SeasonComparison'
import LazyDetails from './LazyDetails'

function ReleaseNotes({ notes }: { notes: string | null }) {
  if (!notes) return null
  return (
    <details className="release-notes" open>
      <summary className="touch-target flex min-h-9 cursor-pointer list-none items-center gap-2 text-sm font-bold text-ink hover:text-accent-bright">
        <Icon name="chevron-right" size={16} className="disclosure-chevron text-accent-bright" />
        Release notes
      </summary>
      <p className="max-w-[70ch] pb-1 text-sm leading-relaxed whitespace-pre-line text-muted wrap-anywhere">{notes}</p>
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

const ignoredNote = (kind: IgnoreKind | null) => IGNORE_KIND_LABELS[ignoreKindOf(kind)].note

const IGNORE_CHOICES: readonly IgnoreKind[] = ['until_targets_change', 'always']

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
  view: SeasonView
  dispatch: Dispatch
  defaultOpen: boolean
  inline?: boolean
}

export default memo(function DetailsSeason({ sectionId, r, view, dispatch, defaultOpen, inline }: Props) {
  const [ruleBusy, sendEdit] = useResultsEdits(edits => edits.ignoring !== null)
  const [initiallyOpen] = useState(defaultOpen)
  const { summary } = view
  const { split, name: seasonName, reading: precise, match } = summary
  const activeReleases = view.activeReleases.join(',')
  const active = new Set(view.activeReleases)
  useEffect(() => {
    if (initiallyOpen) void dispatch({ type: 'season', key: r.key, open: true })
    if (inline)
      return () => {
        void dispatch({ type: 'leave-season', key: r.key })
      }
  }, [dispatch, initiallyOpen, inline, r.key])

  const exclusion = (rule: IgnoreRule, part = '') => {
    const blockedReason = rule.blocked
    return (
      <span
        className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2"
        data-ignore-control={part || 'season'}
      >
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
    <div className="release-list min-w-0 divide-y-2 divide-muted-dim/65 border-t border-muted-dim/40">
      {releases.map(({ release, index }) => (
        <div key={view.rows[index].identity} data-release-index={index}>
          <ReleaseDetails result={r} release={release} row={view.rows[index]} dispatch={dispatch} />
        </div>
      ))}
    </div>
  )

  const manualNote = <span className="details-summary-note text-muted">Manual download only · no public magnet</span>
  const ownershipId = `${sectionId}-ownership`

  const notes = (
    <>
      {view.manualOnly.season && manualNote}
      {r.season_mapping_override && <span className="details-summary-note text-muted">Manual season match</span>}
      {summary.rule.ignored && <span className="details-summary-note text-warn">{ignoredNote(summary.rule.kind)}</span>}
      {summary.ignoredParts.length > 0 && (
        <span className="details-summary-note text-warn">Ignored: {summary.ignoredParts.join(', ')}</span>
      )}
    </>
  )
  const content = (
    <div className="details-season-content">
      {view.availabilityError && (
        <p className="mb-3 text-xs text-warn wrap-anywhere" role="alert">
          Usenet refresh failed: {view.availabilityError}. Last-known results remain visible. Re-check the sources to
          try again.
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
              void sendEdit({
                type: 'correct-match',
                card: cardKey(r),
                result: r,
                season: match.season ? r.season : null,
              })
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
      <ReleaseNotes notes={summary.notes} />
      {summary.unscopedFiles && (
        <p className="details-season-note mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
          <Icon name="info" size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0">
            Your season files could not be matched to single cours, so no cour below is confirmed as owned. Check which
            episodes you have before downloading a cour.
          </span>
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
        const holders = inline && summary.ownedByPart ? part.holders.join(', ') || 'None found' : null
        const ranges = part.releases.map(({ index }) => view.rows[index].episodeRange)
        const episodes = ranges[0] && ranges.every(range => range === ranges[0]) ? ranges[0] : null
        return (
          <LazyDetails
            id={`${sectionId}-cour-${partIndex}`}
            key={part.key}
            className="details-cour"
            open={(initiallyOpen && needsAction) || undefined}
            reveal={part.releases.some(({ index }) => active.has(index)) ? activeReleases : ''}
            aria-label={`${seasonName} · ${part.name}`}
            data-needs-action={needsAction || undefined}
            summary={
              <summary className="details-summary cursor-pointer">
                <span className="details-summary-title">
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 wrap-anywhere">
                    <span className="details-season-name">{part.name}</span>
                    {episodes && <span className="cour-episodes text-sm font-semibold text-muted">{episodes}</span>}
                  </span>
                  <DetailsReading reading={partStatus} />
                </span>
                {(holders || part.ignored || partManual) && (
                  <span className="details-summary-body">
                    {holders && (
                      <span className="details-current-release">
                        In your library · <strong>{holders}</strong>
                      </span>
                    )}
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
              <ReleaseNotes notes={part.notes} />
              {unavailable && <p className="mb-3 text-sm text-muted wrap-anywhere">{unavailable}</p>}
              {part.noDetails && (
                <p className="mb-3 text-sm text-muted">No release details are available for this cour.</p>
              )}
              {part.releases.length > 0 && renderReleases(part.releases)}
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
            onClick={() => void sendEdit({ type: 'correct-match', card: cardKey(r), result: r, season: r.season })}
            aria-label={match.correct.label}
          >
            <Icon name="refresh" size={15} />
            {match.correct.text}
          </button>
        )}
        {exclusion(summary.rule)}
      </div>
    </div>
  )

  return (
    <section
      id={sectionId}
      tabIndex={-1}
      className="details-season min-w-0"
      aria-label={seasonName}
      data-needs-review={precise.kind === 'review' || undefined}
    >
      {inline ? (
        <>
          <SeasonComparison season={r} summary={summary} />
          {notes}
          {content}
        </>
      ) : (
        <LazyDetails
          className="details-season-disclosure"
          open={initiallyOpen || undefined}
          reveal={activeReleases}
          onToggle={event => {
            if (event.target !== event.currentTarget) return
            void dispatch({ type: 'season', key: r.key, open: event.currentTarget.open })
          }}
          summary={
            <summary
              className="details-summary cursor-pointer"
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
                {notes}
                {activeReleases && (
                  <span className="details-summary-note text-accent-bright">
                    Download activity · expand for controls
                  </span>
                )}
              </span>
              <Icon name="chevron-right" size={16} className="disclosure-chevron text-muted" />
            </summary>
          }
        >
          {content}
        </LazyDetails>
      )}
    </section>
  )
})
