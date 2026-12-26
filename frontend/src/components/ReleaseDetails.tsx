import { memo, useContext, useEffect, useId, useRef } from 'react'
import { PlanContext } from '../PlanContext'
import EpisodeCuts from './EpisodeCuts'
import ReleaseTags from './ReleaseTags'
import { cutsListed } from '../../../shared/episode-cuts'
import { chooseCut } from '../episode-cuts'
import { planRowId } from '../upgrade-plan'
import type { Release, ResultItem } from '../types'
import { formatBytes, formatEta, seasonLabel } from '../utils'
import { buttonBase, cx, downloadTextTone } from '../styles'
import Icon from './Icons'
import ProgressFill from './ProgressFill'
import LazyDetails from './LazyDetails'
import { DownloadActions, ImportStatusLine } from './DownloadsPanel'
import { clientName, phaseLabel, protocolClientName, type DownloadEntry } from '../download-entry'
import type { DownloadProtocol } from '../api'
import { DiskLine } from './PlanReview'
import type { Dispatch, RowView, SendPayload } from '../release-actions'
import type { CandidateItem } from '../usenet-review'
import { displayDateTimeMinutes } from '../datetime'

interface Props {
  result: ResultItem
  release: Release
  row: RowView
  dispatch: Dispatch
}

const LEAD_REASON = {
  preferences: ' from your release preferences',
  sendable: ', since it can be sent now',
  order: ', listed first on SeaDex',
}

function CandidateSummary({ item: { candidate, facts, finding } }: { item: CandidateItem }) {
  return (
    <div className="min-w-0 flex-1 basis-60">
      {candidate.info_url ? (
        <a
          className="font-semibold text-accent-bright wrap-anywhere"
          href={candidate.info_url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {candidate.title || 'Untitled post'}
          <span className="sr-only"> on {candidate.indexer || 'the indexer'} (new tab)</span>
        </a>
      ) : (
        <span className="font-semibold text-ink wrap-anywhere">{candidate.title || 'Untitled post'}</span>
      )}
      <span className="mt-0.5 block text-muted">{facts}</span>
      {finding.tone === 'warn' ? (
        <span className="mt-0.5 flex items-start gap-1.5 text-warn">
          <Icon name="alert" size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{finding.text}</span>
        </span>
      ) : (
        <span className={cx('mt-0.5 block', finding.tone === 'quiet' ? 'text-muted' : 'text-ink')}>{finding.text}</span>
      )}
    </div>
  )
}

export default memo(function ReleaseDetails({ result: r, release: rel, row, dispatch }: Props) {
  const { ref, transfers, overall, inClient, complete, send: verdict, whole, prompt, failure, locked: sendLocked } = row
  const isBest = rel.kind === 'best'
  const chosen: DownloadProtocol = verdict.protocol
  const disabled = !verdict.enabled
  const verified = row.yourFiles === 'verified'
  const tracker = rel.tracker.trim()
  const privateTracker = !rel.torrent_available
  const usenet = row.usenet
  const candidates = usenet?.candidates
  const nzbGroup = useId()
  const files = row.files
  const releaseLabel = [seasonLabel(r), rel.part, rel.releaseGroup].filter(Boolean).join(' · ')
  const plan = useContext(PlanContext)
  const planId = planRowId(r.key, rel)
  const pick = plan?.saved.get(planId)
  const inPlan = pick?.identity === row.identity && cutsListed(rel, pick.cuts ?? [])
  const planCuts = inPlan ? pick.cuts : undefined
  useEffect(() => {
    if (inPlan) void dispatch({ type: 'cuts', ref, files: planCuts ?? [] })
  }, [inPlan, planCuts])
  const planPick = (cuts: readonly string[] = []) => ({
    identity: row.identity,
    protocol: chosen,
    ...(cuts.length ? { cuts: [...cuts] } : {}),
    label: `${r.title} · ${releaseLabel}`,
  })
  const pickCut = (file: string) => {
    const files = chooseCut(rel, row.cuts?.chosen ?? [], file)
    void dispatch({ type: 'cuts', ref, files })
    if (inPlan) plan?.save(new Map([[planId, planPick(files)]]))
  }
  const planLabel = inPlan ? 'Remove from plan' : pick ? 'Replace in plan' : 'Add to plan'

  const rowRef = useRef<HTMLElement>(null)
  const downloadRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const confirmWholeRef = useRef<HTMLButtonElement>(null)
  const nzbConfirmRef = useRef<HTMLButtonElement>(null)
  const lowSpaceRef = useRef<HTMLButtonElement>(null)
  const retryRef = useRef<HTMLButtonElement>(null)
  const torrentRadioRef = useRef<HTMLButtonElement>(null)
  const usenetRadioRef = useRef<HTMLButtonElement>(null)
  const keepFocus = useRef(false)
  /**
   * The browser can still report a button it just removed as focused until its next frame: that focus has not moved on
   * anywhere, it is lost.
   */
  const focusIsLost = (current: Element | null) => !current || current === document.body || !current.isConnected
  const focusIsHere = () => {
    const current = document.activeElement
    return focusIsLost(current) || Boolean(rowRef.current?.contains(current))
  }
  useEffect(() => {
    if (prompt?.kind === 'redownload') confirmRef.current?.focus()
    else if (prompt?.kind === 'whole') confirmWholeRef.current?.focus()
    else if (prompt?.kind === 'nzb') nzbConfirmRef.current?.focus()
    else if (prompt?.kind === 'low_space' && focusIsHere()) lowSpaceRef.current?.focus()
  }, [prompt?.id])
  useEffect(() => {
    if (failure && keepFocus.current && focusIsHere()) retryRef.current?.focus()
  }, [failure?.message])
  useEffect(() => {
    if (!keepFocus.current) return
    const current = document.activeElement
    if (!focusIsLost(current) && current !== rowRef.current) {
      keepFocus.current = false
      return
    }
    const button = downloadRef.current
    if (button && !button.disabled) {
      button.focus()
      keepFocus.current = false
    } else rowRef.current?.focus({ preventScroll: true })
  })
  const holdFocus = (action: () => void) => () => {
    keepFocus.current = true
    action()
  }
  const startSend = (payload: SendPayload, asksFirst: boolean) => () => {
    if (!asksFirst) keepFocus.current = true
    void dispatch({ type: 'send', ref, payload })
  }
  const answer = (type: 'confirm' | 'cancel') =>
    holdFocus(() => {
      if (prompt) void dispatch({ type, prompt: prompt.id })
    })

  const buttonTitle = verdict.reason
  const buttonLabel = verdict.label
  const recommended = row.recommended
  const leader = row.leader
  const held = prompt !== null
  const buttonTone = complete
    ? 'border-good/40 bg-good/12 text-good'
    : disabled || held
      ? 'border-line bg-panel-raised text-muted'
      : row.owned
        ? 'border-line bg-transparent text-muted enabled:hover:bg-panel-raised enabled:hover:text-ink'
        : recommended
          ? 'border-transparent bg-accent text-on-accent enabled:hover:bg-accent-bright'
          : 'border-line-strong bg-panel text-ink enabled:hover:bg-panel-raised'
  const statusCopy = complete ? row.status : ''
  const destination = row.destination
  const sending = row.sending === 'season'
  const sendingWhole = row.sending === 'whole'

  const rowAction =
    row.action?.kind === 'link' ? (
      <a
        className={cx(
          buttonBase,
          'release-manual-link min-h-11 min-w-0 max-w-full justify-center border-line-strong bg-panel px-3 text-xs text-ink hover:bg-panel-raised hover:no-underline max-[600px]:w-full',
        )}
        href={row.action.href}
        target="_blank"
        rel="noopener"
      >
        {row.action.label}
        <Icon name="chevron-right" size={15} />
        <span className="sr-only"> (new tab)</span>
      </a>
    ) : (
      row.action?.kind === 'button' && (
        <button
          ref={downloadRef}
          type="button"
          className={cx(
            buttonBase,
            'release-download-button min-h-11 min-w-0 max-w-full justify-center px-3 text-xs max-[600px]:w-full',
            buttonTone,
          )}
          disabled={disabled || sendLocked || held}
          aria-busy={sending}
          title={buttonTitle}
          // The accessible name starts with the visible label so voice control can target it.
          aria-label={`${buttonLabel} · ${r.title} · ${releaseLabel}`}
          aria-description={buttonTitle}
          data-recommended={recommended || undefined}
          onClick={startSend({ kind: 'season' }, row.owned)}
        >
          {sending ? (
            <span
              className="size-4 shrink-0 animate-spin rounded-full border-2 border-current/30 border-t-current"
              aria-hidden="true"
            />
          ) : complete ? (
            <Icon name="check" size={17} />
          ) : (
            <Icon name="download" size={17} />
          )}
          <span className="min-w-0 wrap-anywhere">{sending ? `Sending to ${destination}…` : buttonLabel}</span>
        </button>
      )
    )

  const method = row.method
  const pickMethod = (protocol: DownloadProtocol) => {
    void dispatch({ type: 'pick', ref, protocol })
    ;(protocol === 'torrent' ? torrentRadioRef : usenetRadioRef).current?.focus()
  }
  const methodButton =
    'touch-target inline-flex min-h-9 cursor-pointer items-center rounded-lg border px-3 text-xs font-semibold transition-colors'
  const methodPicker = method && (
    <div
      className="release-method flex flex-wrap items-center gap-1.5"
      role="radiogroup"
      aria-label={`Download method · ${releaseLabel}`}
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
        event.preventDefault()
        const next: DownloadProtocol = chosen === 'torrent' ? 'usenet' : 'torrent'
        if (method[next].usable) pickMethod(next)
      }}
    >
      <button
        ref={torrentRadioRef}
        type="button"
        role="radio"
        aria-checked={chosen === 'torrent'}
        tabIndex={method.tabStop === 'torrent' ? 0 : -1}
        disabled={!method.torrent.usable}
        title={method.torrent.title}
        onClick={() => pickMethod('torrent')}
        className={cx(
          methodButton,
          chosen === 'torrent'
            ? 'border-accent bg-accent/14 text-ink'
            : 'border-line bg-panel text-muted hover:text-ink',
          !method.torrent.usable && 'cursor-not-allowed opacity-50',
        )}
      >
        Torrent
      </button>
      <button
        ref={usenetRadioRef}
        type="button"
        role="radio"
        aria-checked={chosen === 'usenet'}
        tabIndex={method.tabStop === 'usenet' ? 0 : -1}
        disabled={!method.usenet.usable}
        title={method.usenet.title}
        onClick={() => pickMethod('usenet')}
        className={cx(
          methodButton,
          chosen === 'usenet' ? 'border-sky bg-sky/14 text-ink' : 'border-line bg-panel text-muted hover:text-ink',
          !method.usenet.usable && 'cursor-not-allowed opacity-50',
        )}
      >
        Usenet
      </button>
    </div>
  )

  return (
    <article
      ref={rowRef}
      tabIndex={-1}
      className="release-row min-w-0 wrap-anywhere"
      aria-label={releaseLabel}
      data-owned={row.owned || undefined}
    >
      <div className="release-summary">
        <div className="release-description min-w-0">
          <header className="release-identity min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 text-base font-extrabold text-ink">{rel.releaseGroup}</span>
              {row.owned && !verified ? (
                <span className="inline-flex items-center gap-1 text-xs font-bold text-good">
                  <Icon name="check" size={14} /> Owned
                </span>
              ) : (
                recommended &&
                r.releases.length > 1 &&
                verdict.enabled &&
                !row.targeted && (
                  <span className="release-suggestion inline-flex items-center gap-1 text-xs font-bold text-accent-bright">
                    <Icon name="arrow-up" size={14} /> Suggested
                  </span>
                )
              )}
              {row.targeted && (
                <span
                  className="release-target inline-flex items-center gap-1 text-xs font-semibold text-accent-bright"
                  title="Your release preferences rank this release first. The upgrade plan chooses it for you once you change any release preference."
                >
                  <Icon name="sparkles" size={13} />
                  Your target
                  <span className="sr-only">
                    : your release preferences rank this release first. The upgrade plan chooses it for you once you
                    change any release preference.
                  </span>
                </span>
              )}
            </div>
            <div className="release-metadata mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
              <span
                className={cx(
                  'release-kind inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold',
                  isBest ? 'bg-seadex-best text-on-seadex-best' : 'bg-seadex-alternative text-on-seadex-alternative',
                )}
              >
                {isBest && <Icon name="star" size={13} className="shrink-0 fill-current" />}
                {isBest ? 'SeaDex best' : 'SeaDex alternative'}
              </span>
              <span className="release-scope">
                {seasonLabel(r)}
                {rel.part ? ` · ${rel.part}` : ''}
              </span>
              {(rel.quality || (!privateTracker && tracker)) && (
                <span>{[rel.quality, !privateTracker && tracker].filter(Boolean).join(' · ')}</span>
              )}
              {privateTracker && (
                <span
                  className="release-private inline-flex min-w-0 max-w-full items-center gap-1"
                  title={tracker ? `${tracker} is a private tracker` : 'This release is on a private tracker'}
                >
                  <Icon name="lock" size={13} className="shrink-0" />
                  <span className="min-w-0">Private tracker{tracker ? ` · ${tracker}` : ''}</span>
                </span>
              )}
              <ReleaseTags tags={row.tags} />
            </div>
          </header>
          {row.episodeSummary && (
            <p className="m-0 mb-3 text-xs font-medium text-muted wrap-anywhere">{row.episodeSummary}</p>
          )}
          {leader && (
            <p className="release-difference m-0 mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
              <Icon name="info" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 wrap-anywhere">
                <span className="font-semibold text-ink">
                  {leader.group} is the suggested pick
                  {LEAD_REASON[leader.why]}.
                </span>{' '}
                {leader.difference
                  ? `This one: ${leader.difference}.`
                  : 'SeaDex lists the same tags, quality and size for both.'}
              </span>
            </p>
          )}
          {verified && (
            <p className="m-0 mb-3 flex items-start gap-1.5 text-xs font-semibold text-good">
              <Icon name="check" size={14} className="mt-0.5 shrink-0" />
              <span>Your files match this release exactly.</span>
            </p>
          )}
          {row.yourFiles === 'sibling' && (
            <p className="m-0 mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
              <Icon name="info" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0">
                Your {rel.releaseGroup} files are the group's other release listed here, not this one.
              </span>
            </p>
          )}
          {row.yourFiles === 'partial' && (
            <p className="m-0 mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
              <Icon name="info" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0">
                Your {rel.releaseGroup} files hold only some of these episodes. They count for the episodes they hold,
                not as this whole release.
              </span>
            </p>
          )}
          {row.yourFiles === 'mismatched' && (
            <p className="m-0 mb-3 flex items-start gap-1.5 text-xs text-warn" role="note">
              <Icon name="alert" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0">
                <span className="font-semibold">Your {rel.releaseGroup} files differ from this release.</span>
                <span className="mt-0.5 block text-ink">
                  Their sizes do not match the files SeaDex lists, so they are an earlier version or a different release
                  by the same group.
                </span>
              </span>
            </p>
          )}
          {row.exclusion &&
            (row.exclusion.downloadable ? (
              <p className="m-0 mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
                <Icon name="ban" size={14} className="mt-0.5 shrink-0" />
                <span className="min-w-0">
                  <span className="font-semibold text-ink">{row.exclusion.title}</span>
                  <span className="mt-0.5 block">
                    {row.exclusion.detail}
                    {row.manualOnly ? '' : ' You can still download it here.'}
                  </span>
                </span>
              </p>
            ) : (
              <p className="release-misfit m-0 mb-3 flex items-start gap-1.5 text-xs text-warn" role="note">
                <Icon name="alert" size={14} className="mt-0.5 shrink-0" />
                <span className="min-w-0">
                  <span className="font-semibold">{row.exclusion.title}</span>
                  <span className="mt-0.5 block text-ink">{row.exclusion.detail}</span>
                </span>
              </p>
            ))}
          {row.wrongEpisodes && (
            <p className="m-0 mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
              <Icon name="info" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0">{row.wrongEpisodes}</span>
            </p>
          )}
          {row.bundledSpecials && (
            <p className="release-bundled m-0 mb-3 flex items-start gap-1.5 text-xs text-muted" role="note">
              <Icon name="info" size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 wrap-anywhere">{row.bundledSpecials}</span>
            </p>
          )}
        </div>
        {whole && (!row.manualOnly || whole.enabled) && (
          <div className="release-whole mb-3 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0 flex-1 basis-44">
              <p className="m-0 text-sm font-semibold text-ink">Whole release</p>
              <p className="release-whole-facts mt-0.5 mb-0 text-xs text-muted wrap-anywhere">
                {whole.facts || whole.reason}
              </p>
            </div>
            <button
              type="button"
              className={cx(
                buttonBase,
                'release-whole-button min-h-11 min-w-0 max-w-full justify-center px-3 text-xs max-[600px]:w-full',
                whole.enabled && !held
                  ? 'border-line-strong bg-panel text-ink enabled:hover:bg-panel-raised'
                  : 'border-line bg-panel-raised text-muted',
              )}
              disabled={!whole.enabled || sendLocked || held}
              aria-busy={sendingWhole}
              title={whole.reason}
              aria-label={`${whole.label} · ${r.title} · ${releaseLabel}`}
              aria-description={whole.reason}
              onClick={startSend({ kind: 'whole' }, whole.everyHeld)}
            >
              {sendingWhole ? (
                <span
                  className="size-4 shrink-0 animate-spin rounded-full border-2 border-current/30 border-t-current"
                  aria-hidden="true"
                />
              ) : (
                <Icon name={whole.complete ? 'check' : 'download'} size={17} />
              )}
              <span className="min-w-0 wrap-anywhere">
                {sendingWhole ? `Sending to ${protocolClientName(whole.protocol)}…` : whole.label}
              </span>
            </button>
            {prompt?.kind === 'whole' && (
              <div className="release-alert release-alert-neutral basis-full" role="alert">
                <p className="m-0 flex items-start gap-1.5 text-sm font-semibold text-ink">
                  <Icon name="info" size={15} className="mt-0.5 shrink-0" />
                  <span>Every season already holds this release</span>
                </p>
                <p className="mt-1 mb-0 text-xs text-muted wrap-anywhere">
                  Sending it again downloads the whole release to {prompt.destination} alongside the files you have.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    ref={confirmWholeRef}
                    type="button"
                    className={cx(
                      buttonBase,
                      'min-h-11 border-line-strong bg-panel px-3 text-xs text-ink enabled:hover:bg-panel-raised',
                    )}
                    disabled={sendLocked}
                    onClick={answer('confirm')}
                  >
                    <Icon name="download" size={15} />
                    Re-download anyway
                  </button>
                  <button
                    type="button"
                    className={cx(
                      buttonBase,
                      'min-h-11 border-transparent bg-transparent px-3 text-xs text-muted enabled:hover:text-ink',
                    )}
                    onClick={answer('cancel')}
                  >
                    Keep current files
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {row.cuts && (
          <div className="release-cuts mb-3 grid gap-2">
            <EpisodeCuts
              view={row.cuts}
              name={`${r.title} · ${releaseLabel}`}
              disabled={sendLocked || held || Boolean(inPlan && plan?.locked)}
              onChoose={pickCut}
            />
          </div>
        )}
        <div className="release-decision flex min-w-0 flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1 basis-44">
            {row.decision === 'status' ? (
              <p
                className={cx('m-0 text-sm font-semibold wrap-anywhere', inClient ? 'text-accent-bright' : 'text-ink')}
              >
                {row.status}
              </p>
            ) : row.decision === 'forbidden' ? (
              <div className="release-manual">
                <p className="m-0 text-sm font-semibold text-ink">Not offered for download</p>
                <p className="mt-1 mb-0 max-w-[60ch] text-xs text-muted wrap-anywhere">
                  Sonarr cannot import this release for your series. Get it from its tracker yourself if you want it
                  outside Sonarr{rel.size > 0 ? ` (${formatBytes(rel.size)})` : ''}.
                </p>
              </div>
            ) : row.decision === 'public_only' ? (
              <div className="release-manual">
                <p className="m-0 text-sm font-semibold text-ink">Not offered in public-tracker mode</p>
                <p className="mt-1 mb-0 max-w-[60ch] text-xs text-muted wrap-anywhere">
                  {row.owned
                    ? 'You own this private-tracker release, so it is listed here and counts toward your library. '
                    : ''}
                  Private-tracker releases are never downloaded or targeted while only public trackers are used.
                </p>
              </div>
            ) : row.decision === 'manual' ? (
              <div className="release-manual">
                <p className="m-0 text-sm font-semibold text-ink">Manual download only</p>
                <p className="mt-1 mb-0 max-w-[60ch] text-xs text-muted wrap-anywhere">
                  {tracker ? `${tracker} is a private tracker` : 'This release is on a private tracker'}, so there is no
                  public magnet to send to qBittorrent. Download it from the tracker yourself
                  {rel.size > 0 ? ` (${formatBytes(rel.size)})` : ''}.
                </p>
                {row.usenetEnabled && row.manualSource && (
                  <a
                    className="touch-target mt-1 inline-flex min-h-8 items-center gap-1 text-xs font-semibold text-accent-bright"
                    href={row.manualSource.href}
                    target="_blank"
                    rel="noopener"
                  >
                    {row.manualSource.label}
                    <Icon name="chevron-right" size={14} />
                    <span className="sr-only"> (new tab)</span>
                  </a>
                )}
              </div>
            ) : row.decision === 'usenet_only' ? (
              <p className="m-0 text-sm font-semibold text-ink wrap-anywhere">
                Usenet only — individual download unavailable
              </p>
            ) : (
              <>
                <dl className="release-sizes m-0 flex flex-wrap gap-x-6 gap-y-2 wrap-anywhere">
                  <div>
                    <dt className="mb-0.5 text-xs text-muted">Download size</dt>
                    <dd className="m-0 text-base font-bold tabular-nums text-ink">{row.sizes.download}</dd>
                  </div>
                  {row.sizes.libraryChange && (
                    <div>
                      <dt className="mb-0.5 text-xs text-muted">Library change</dt>
                      <dd className="m-0 text-base font-bold tabular-nums text-ink">{row.sizes.libraryChange}</dd>
                    </div>
                  )}
                </dl>
                {verdict.facts ? (
                  <p className="release-send-facts mt-1.5 mb-0 text-sm text-muted wrap-anywhere">{verdict.facts}</p>
                ) : (
                  disabled && (
                    <p className="release-blocked-reason mt-1.5 mb-0 flex items-start gap-1.5 text-xs text-muted wrap-anywhere">
                      <Icon name="info" size={13} className="mt-0.5 shrink-0" />
                      <span className="min-w-0">{verdict.reason}</span>
                    </p>
                  )
                )}
              </>
            )}
            {row.sizes.note && <p className="mt-1 mb-0 max-w-[70ch] text-xs text-muted">{row.sizes.note}</p>}
          </div>
          {(methodPicker || rowAction) && (
            <div className="release-action flex min-w-0 max-w-full flex-col items-end gap-2">
              {methodPicker}
              {rowAction}
              {plan && row.planEligible && (inPlan || verdict.enabled) && (
                <button
                  type="button"
                  className="touch-target inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-bold text-accent-bright hover:bg-accent/10 disabled:opacity-50"
                  disabled={plan.locked || held || sendLocked}
                  aria-label={`${planLabel} · ${r.title} · ${releaseLabel}`}
                  onClick={() => plan.save(new Map([[planId, inPlan ? null : planPick(row.cuts?.chosen)]]))}
                >
                  <Icon name={inPlan ? 'check' : pick ? 'refresh' : 'plus'} size={15} />
                  {planLabel}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {prompt?.kind === 'low_space' && (
        <div className="release-alert release-alert-warn mt-3" role="alert">
          <p className="m-0 flex items-start gap-1.5 text-sm font-semibold text-warn">
            <Icon name="alert" size={15} className="mt-0.5 shrink-0" />
            <span>
              {prompt.reason === 'low' ? 'Not enough free space for this release' : 'Free space could not be checked'}
            </span>
          </p>
          <ul className="mt-2 mb-0 list-none divide-y divide-line p-0">
            {prompt.checks.map((check, index) => (
              <DiskLine key={`${check.client}-${index}`} check={check} />
            ))}
          </ul>
          <p className="mt-2 mb-0 text-xs text-muted">
            {prompt.reason === 'low'
              ? 'The download stalls when the disk fills up and resumes once space is freed.'
              : `${prompt.clients} did not report free space, so the fit cannot be confirmed. The download stalls if the disk fills up.`}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-warn/45 bg-warn/12 px-3 text-xs text-warn enabled:hover:bg-warn/20',
              )}
              onClick={answer('confirm')}
              disabled={sendLocked}
            >
              <Icon name="download" size={15} />
              Send anyway
            </button>
            <button
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-line bg-panel px-3 text-xs text-ink enabled:hover:bg-panel-raised',
              )}
              ref={lowSpaceRef}
              onClick={answer('cancel')}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {prompt?.kind === 'nzb' && (
        <div className="release-alert release-alert-warn mt-3" role="alert">
          <p className="m-0 flex items-start gap-1.5 text-sm font-semibold text-warn">
            <Icon name="alert" size={15} className="mt-0.5 shrink-0" />
            <span>
              {prompt.findings.length > 1
                ? 'These NZBs were not proven to be this release'
                : 'This NZB was not proven to be this release'}
            </span>
          </p>
          {prompt.findings.length > 1 ? (
            <>
              <ul className="mt-1 mb-0 list-none space-y-1 p-0 text-xs text-ink wrap-anywhere">
                {prompt.findings.map(({ label, text }) => (
                  <li key={label}>
                    <span className="font-semibold">{label}.</span> {text}
                  </li>
                ))}
              </ul>
              <p className="mt-1 mb-0 text-xs text-ink wrap-anywhere">
                Download them only if you checked them on {prompt.indexer}. SABnzbd downloads each whole post{' '}
                {prompt.category}.
              </p>
            </>
          ) : (
            <p className="mt-1 mb-0 text-xs text-ink wrap-anywhere">
              {prompt.findings[0]?.text} Download it only if you checked it on {prompt.indexer}. SABnzbd downloads the
              whole post {prompt.category}.
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              ref={nzbConfirmRef}
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-warn/45 bg-warn/12 px-3 text-xs text-warn enabled:hover:bg-warn/20',
              )}
              disabled={sendLocked}
              onClick={answer('confirm')}
            >
              <Icon name="download" size={15} />
              Download anyway
            </button>
            <button
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-transparent bg-transparent px-3 text-xs text-muted enabled:hover:text-ink',
              )}
              onClick={answer('cancel')}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {prompt?.kind === 'redownload' && (
        <div className="release-alert release-alert-neutral mt-3" role="alert">
          <p className="m-0 flex items-start gap-1.5 text-sm font-semibold text-ink">
            <Icon name="info" size={15} className="mt-0.5 shrink-0" />
            <span>You already have this release</span>
          </p>
          <p className="mt-1 mb-0 text-xs text-muted wrap-anywhere">
            Sending it again downloads {prompt.what} to {prompt.destination} alongside the files you have.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              ref={confirmRef}
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-line-strong bg-panel px-3 text-xs text-ink enabled:hover:bg-panel-raised',
              )}
              disabled={sendLocked}
              onClick={answer('confirm')}
            >
              <Icon name="download" size={15} />
              Re-download anyway
            </button>
            <button
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-transparent bg-transparent px-3 text-xs text-muted enabled:hover:text-ink',
              )}
              onClick={answer('cancel')}
            >
              Keep current files
            </button>
          </div>
        </div>
      )}
      {failure && prompt?.kind !== 'low_space' && (
        <div className="release-alert release-alert-bad mt-3" role="alert">
          <p className="m-0 flex items-start gap-1.5 text-sm font-semibold text-bad">
            <Icon name="alert" size={15} className="mt-0.5 shrink-0" />
            <span>Could not send this release</span>
          </p>
          <p className="mt-1 mb-0 text-xs text-ink wrap-anywhere">{failure.message}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-line-strong bg-panel px-3 text-xs text-ink enabled:hover:bg-panel-raised',
              )}
              ref={retryRef}
              onClick={holdFocus(() => void dispatch({ type: 'retry', ref }))}
              disabled={sendLocked || !failure.retryable}
            >
              <Icon name="refresh" size={15} />
              Try again
            </button>
            <button
              type="button"
              className={cx(
                buttonBase,
                'min-h-11 border-transparent bg-transparent px-3 text-xs text-muted enabled:hover:text-ink',
              )}
              onClick={holdFocus(() => void dispatch({ type: 'dismiss', ref }))}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {usenet && (
        <div className="release-usenet mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-2.5 text-xs">
          <span
            className={cx(
              'font-semibold',
              usenet.tone === 'good' ? 'text-good' : usenet.tone === 'warn' ? 'text-warn' : 'text-muted',
            )}
          >
            {usenet.label}
          </span>
          {usenet.detail && (
            <span
              className={cx('min-w-0 basis-44 flex-1 wrap-anywhere', usenet.detail.warn ? 'text-warn' : 'text-muted')}
            >
              {usenet.detail.text}
            </span>
          )}
          {usenet.recheck && (
            <button
              type="button"
              className="touch-target inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 font-semibold text-accent-bright hover:bg-accent/10"
              onClick={() => void dispatch({ type: 'usenet', ref, work: 'refresh' })}
              title="Re-check AnimeTosho and AmeNZB for this season"
              aria-label={`Re-check Usenet sources · ${releaseLabel}`}
            >
              <Icon name="refresh" size={13} />
              Re-check
            </button>
          )}
          {usenet.search && (
            <button
              type="button"
              className="touch-target inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 font-semibold text-accent-bright hover:bg-accent/10"
              onClick={() => void dispatch({ type: 'usenet', ref, work: 'search' })}
              title="Search the Usenet indexers in Prowlarr for this release. Each NZB checked counts toward the indexer's download limit."
              aria-label={`${usenet.search.again ? 'Search Prowlarr again' : 'Search Prowlarr'} · ${releaseLabel}`}
            >
              <Icon name="search" size={13} />
              {usenet.search.again ? 'Search again' : 'Search Prowlarr'}
            </button>
          )}
          {usenet.check && (
            <button
              type="button"
              className="touch-target inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 font-semibold text-accent-bright hover:bg-accent/10 disabled:cursor-not-allowed disabled:opacity-50"
              onClick={() => void dispatch({ type: 'usenet', ref, work: 'check' })}
              disabled={!usenet.check.enabled}
              title="Fetch the best result's NZB and compare its files with this release. It counts toward the indexer's download limit."
              aria-label={`Check now · ${releaseLabel}`}
            >
              <Icon name="check" size={13} />
              Check now
            </button>
          )}
          {usenet.checked && (
            <span className="basis-full text-muted">
              {usenet.checked.stale ? 'Last-known cached result' : 'Cached result'} · Last checked{' '}
              <time dateTime={usenet.checked.at}>{displayDateTimeMinutes(usenet.checked.at)}</time>
              {usenet.checked.refreshing ? ' · Refreshing…' : ''}
            </span>
          )}
          {usenet.firstCheck && (
            <span className="basis-full text-muted" role="status">
              Checking Usenet sources. No previous provider check.
            </span>
          )}
          {usenet.refreshError && (
            <span className="basis-full text-warn wrap-anywhere" role="status">
              Refresh failed: {usenet.refreshError.message}.{' '}
              {usenet.refreshError.usable
                ? 'Last-known availability is still shown. The download review revalidates the source.'
                : 'Re-check the sources to try again.'}
            </span>
          )}
          {candidates && (
            <div className="release-nzb-candidates basis-full">
              <p className="m-0 text-muted">{candidates.intro}</p>
              {candidates.uploads.map(({ source, number, label, list }) => (
                <div
                  key={source}
                  className="mt-2.5 first-of-type:mt-1.5"
                  role={label ? 'radiogroup' : undefined}
                  aria-label={label ? `NZB for upload ${number} · ${releaseLabel}` : undefined}
                >
                  {label && <p className="m-0 mb-1.5 font-semibold text-ink">{label}</p>}
                  {list.length > 0 ? (
                    <ul className="m-0 list-none divide-y divide-line rounded-lg border border-line p-0">
                      {list.map(item => (
                        <li
                          key={item.candidate.entry_id}
                          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2"
                        >
                          <CandidateSummary item={item} />
                          {item.choosable && label && (
                            <label
                              className={cx(
                                'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border px-3 font-semibold transition-colors',
                                'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent-bright',
                                item.chosen ? 'border-accent bg-accent/14 text-ink' : 'border-line bg-panel text-muted',
                                !candidates.sendable || sendLocked
                                  ? 'cursor-not-allowed opacity-50'
                                  : 'cursor-pointer hover:text-ink',
                              )}
                            >
                              <input
                                type="radio"
                                className="accent-accent"
                                name={`${nzbGroup}-${source}`}
                                checked={item.chosen}
                                disabled={!candidates.sendable || sendLocked}
                                aria-label={`Use for upload ${number} · ${item.candidate.title}`}
                                onChange={() =>
                                  void dispatch({ type: 'nzb', ref, source, nzb: item.candidate.entry_id })
                                }
                              />
                              Use for upload {number}
                            </label>
                          )}
                          {item.choosable && !label && (
                            <button
                              type="button"
                              className={cx(
                                buttonBase,
                                'min-h-11 shrink-0 border-line-strong bg-panel px-3 text-xs text-ink enabled:hover:bg-panel-raised',
                              )}
                              disabled={!candidates.sendable || sendLocked}
                              title={
                                candidates.ready
                                  ? 'Send this NZB to SABnzbd after confirming it'
                                  : 'Set up SABnzbd first'
                              }
                              aria-label={`Download this NZB · ${item.candidate.title}`}
                              onClick={() =>
                                void dispatch({
                                  type: 'send',
                                  ref,
                                  payload: { kind: 'nzb', nzb: item.candidate.entry_id },
                                })
                              }
                            >
                              <Icon name="download" size={14} />
                              Download this NZB
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="m-0 text-muted">No result was found for this upload.</p>
                  )}
                </div>
              ))}
              {candidates.choice && (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                  <p className="m-0 min-w-0 flex-1 basis-60 text-muted wrap-anywhere" role="status">
                    {candidates.choice.waits ?? 'Every upload has its NZB.'}
                  </p>
                  <button
                    type="button"
                    className={cx(
                      buttonBase,
                      'min-h-11 shrink-0 border-line-strong bg-panel px-3 text-xs text-ink enabled:hover:bg-panel-raised',
                    )}
                    disabled={!candidates.sendable || sendLocked || candidates.choice.waits !== null}
                    title={
                      candidates.ready ? 'Send these NZBs to SABnzbd after confirming them' : 'Set up SABnzbd first'
                    }
                    aria-label={`Download the chosen NZBs · ${releaseLabel}`}
                    onClick={() =>
                      candidates.choice &&
                      void dispatch({ type: 'send', ref, payload: { kind: 'nzb', nzb: candidates.choice.nzbs } })
                    }
                  >
                    <Icon name="download" size={14} />
                    Download the chosen NZBs
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {files?.state === 'loading' && (
        <p className="release-files-loading mt-3 mb-0 flex min-h-8 items-center text-xs text-muted" role="status">
          Loading files…
        </p>
      )}
      {files?.state === 'failed' && (
        <div className="release-files-failed mt-3 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="min-w-0 text-muted wrap-anywhere" role="status">
            Could not load the files: {files.error}
          </span>
          <button
            type="button"
            className="touch-target cursor-pointer rounded-md font-semibold text-accent-bright hover:underline"
            aria-label={`Retry loading the ${rel.releaseGroup} files`}
            onClick={() => void dispatch({ type: 'files', work: 'retry' })}
          >
            Retry
          </button>
        </div>
      )}
      {files?.state === 'ready' && (
        <LazyDetails
          className="mt-2 min-w-0"
          summary={
            <summary className="touch-target flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded-md text-xs font-semibold text-accent-bright [&::-webkit-details-marker]:hidden">
              <Icon name="chevron-right" size={14} className="disclosure-chevron" />
              {files.selected ? 'View' : 'Inspect'} {files.files.length} {files.selected ? 'selected' : 'release'} file
              {files.files.length === 1 ? '' : 's'}
            </summary>
          }
        >
          <ul
            className="app-scrollbar mt-2 mb-0 max-h-52 list-none overflow-y-auto rounded-lg bg-canvas/50 px-3 py-2"
            aria-label={`${rel.releaseGroup} ${files.selected ? 'selected' : 'release'} files`}
          >
            {files.files.map(file => (
              <li key={file.name} className="flex flex-wrap justify-between gap-x-3 gap-y-1 py-1.5 text-xs">
                <span className="min-w-0 flex-1 basis-40 text-muted wrap-anywhere">{file.name}</span>
                <span className="shrink-0 tabular-nums text-muted">
                  {file.size === null ? 'Size unavailable' : formatBytes(file.size) || '0 B'}
                </span>
              </li>
            ))}
          </ul>
          {files.fullRelease && (
            <p className="mt-2 mb-0 text-xs text-muted">
              Full release · <span className="tabular-nums">{formatBytes(rel.size)}</span>. Only the selected files
              download.
            </p>
          )}
        </LazyDetails>
      )}
      {overall && (
        <div className="mt-3 border-t border-line pt-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
            <span className="font-semibold text-ink">{overall.phaseSummary}</span>
            {overall.total > 0 && (
              <span className="text-muted">
                {overall.percent.toFixed(1)}% · {formatBytes(overall.downloaded) || '0 B'} /{' '}
                {overall.unknown > 0 ? '~' : ''}
                {formatBytes(overall.total)}
              </span>
            )}
          </div>
          {overall.anyBar && (
            <div
              role="progressbar"
              aria-label={`Overall download progress · ${releaseLabel}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={overall.percent}
              aria-valuetext={`${overall.phaseSummary} · ${overall.percent.toFixed(1)}%`}
              className="h-1.5 overflow-hidden rounded-full bg-panel-raised"
            >
              <ProgressFill percent={overall.percent} className="bg-accent" />
            </div>
          )}
          {(overall.speed > 0 || overall.unknown > 0) && (
            <p className="mt-2 mb-0 text-xs text-muted wrap-anywhere">
              {[
                overall.speed > 0 ? `${formatBytes(overall.speed)}/s` : '',
                overall.speed > 0 ? formatEta(Math.max(0, overall.total - overall.downloaded), overall.speed) : '',
                overall.unknown > 0
                  ? `size not known yet for ${overall.unknown} download${overall.unknown === 1 ? '' : 's'}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          <details className="mt-2 min-w-0" open={overall.attention > 0 || undefined}>
            <summary className="touch-target flex min-h-8 w-fit cursor-pointer list-none items-center gap-1.5 rounded-md text-xs font-semibold text-accent-bright [&::-webkit-details-marker]:hidden">
              <Icon name="chevron-right" size={14} className="disclosure-chevron" />
              {transfers.length} downloads
              {overall.attention > 0 && (
                <span className="font-normal text-warn">· {overall.attention} need attention</span>
              )}
            </summary>
            {transfers.map(transfer => renderTransfer(transfer.entry, transfer.name, true))}
          </details>
        </div>
      )}
      {transfers.length === 1 && renderTransfer(transfers[0].entry, transfers[0].name, false)}
      <span className="sr-only" role="status" aria-atomic="true">
        {statusCopy && `${rel.releaseGroup} · ${statusCopy}`}
      </span>
    </article>
  )

  function renderTransfer(transfer: DownloadEntry, name: RowView['transfers'][number]['name'], nested: boolean) {
    const percent = Math.max(0, Math.min(100, Math.round(transfer.progress * 1000) / 10))
    const showsBar = transfer.phase !== 'complete'
    const client = clientName(transfer.client)
    return (
      <div key={transfer.record_id} className={cx('border-t border-line', nested ? 'mt-2 pt-2.5' : 'mt-3 pt-3')}>
        {name && (
          <p className="m-0 mb-1.5 text-xs font-semibold text-ink wrap-anywhere" title={name.path}>
            {name.label}
          </p>
        )}
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
          <span className={cx('font-semibold', downloadTextTone(transfer.phase))}>
            {transfer.phase === 'complete' ? `Completed in ${client}` : `${phaseLabel(transfer.phase)} in ${client}`}
          </span>
          {transfer.total_size > 0 && (
            <span className="text-muted">
              {percent.toFixed(1)}% · {formatBytes(transfer.downloaded) || '0 B'} / {formatBytes(transfer.total_size)}
            </span>
          )}
        </div>
        {showsBar && (
          <div
            role="progressbar"
            aria-label={`Download progress · ${releaseLabel}${nested && name ? ` · ${name.label}` : ''}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={transfer.phase === 'acceptance_unknown' ? undefined : percent}
            aria-valuetext={`${phaseLabel(transfer.phase)} · ${percent.toFixed(1)}%`}
            className="h-1.5 overflow-hidden rounded-full bg-panel-raised"
          >
            <ProgressFill
              percent={percent}
              sliver={transfer.phase === 'queued' || transfer.phase === 'acceptance_unknown'}
              className="bg-accent"
            />
          </div>
        )}
        {transfer.phase === 'error' && (
          <div className="mt-3 rounded-lg bg-bad/5 p-3">
            <p className="m-0 text-sm font-semibold text-bad">{client} reported a download error</p>
            <p className="mt-1 mb-2 text-xs text-ink wrap-anywhere">
              {transfer.error || `Open this download in ${client}, resolve the issue, then retry.`}
            </p>
          </div>
        )}
        {transfer.phase === 'acceptance_unknown' && (
          <p className="mt-2 mb-0 text-xs text-warn">
            {client} was asked to start this download but did not confirm it. It is picked up automatically if it
            appears in {client}. If it is not there, stop tracking it to send it again.
          </p>
        )}
        {transfer.phase === 'missing' && (
          <p className="mt-2 mb-0 text-xs text-bad">
            This download is no longer in {client}. Remove the entry and send it again if you still want it.
          </p>
        )}
        {transfer.unbound && (
          <p className="mt-2 mb-0 text-xs text-warn">
            This download belongs to a different client URL and cannot be controlled from here.
          </p>
        )}
        {transfer.error &&
          !transfer.unbound &&
          !['error', 'acceptance_unknown', 'missing'].includes(transfer.phase) && (
            <p className="mt-2 mb-0 text-xs text-warn wrap-anywhere">{transfer.error}</p>
          )}
        {transfer.import && transfer.import.state !== 'waiting' && (
          <div className="mt-2">
            <ImportStatusLine entry={transfer} />
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted wrap-anywhere">
            {transfer.phase === 'downloading'
              ? [
                  transfer.speed > 0 ? `${formatBytes(transfer.speed)}/s` : '',
                  formatEta(Math.max(0, transfer.total_size - transfer.downloaded), transfer.speed),
                ]
                  .filter(Boolean)
                  .join(' · ')
              : transfer.phase === 'post_processing' || transfer.phase === 'unpacking'
                ? `${client} is preparing the files…`
                : ''}
          </span>
          <span className="ml-auto inline-flex gap-2">
            <DownloadActions
              entry={transfer}
              busy={row.busy}
              onPause={() => void dispatch({ type: 'pause', entry: transfer })}
              onResume={() => void dispatch({ type: 'resume', entry: transfer })}
              onRemove={() => void dispatch({ type: 'ask-remove', entry: transfer })}
              name={nested ? name?.label : undefined}
            />
          </span>
        </div>
      </div>
    )
  }
})
