// Bulk review: everything the bulk download review decides. AnimeTab's bulk actions feed it the results the review
// covers, the send routes, whether release preferences name a target, and the batch it started (`sync`); the
// dialog renders its snapshot and sends commands, and never derives a row, a send or a gate itself.
//
// The store sorts the wanted parts into what can be sent and what cannot, keeps the person's picks (which rows,
// which release, which protocol), observes the Usenet availability of the rows it can offer, has the server check
// the rows chosen for Usenet once per review, and runs the server's review of the selection (the preflight) once
// those checks are done. It reaches the outside world only through `BulkReviewPorts`; the browser's adapter is in
// `useBulkReview.ts`, the tests use an in-memory one.

import { wantedParts } from '../../shared/download-plan.js'
import {
  jobResult,
  type DownloadJobStatus,
  type DownloadPreflight,
  type DownloadProtocol,
  type DownloadSelection,
  type SubmissionRow,
} from '../../shared/download-contracts.js'
import { rowKey } from '../../shared/ids.js'
import { seasonPart } from '../../shared/season-parts.js'
import { releaseIdentity } from '../../shared/releases.js'
import type { UsenetAvailabilityResult, UsenetProof } from '../../shared/usenet-contracts.js'
import { jobProgress } from './bulk-operation.js'
import { awaitsCheck, type BrowserSendRoutes } from './send-routes.js'
import type { Release, ResultItem } from './types.js'
import {
  availabilityKey as rowId,
  type AvailabilityRow,
  type AvailabilitySnapshot,
  type observeUsenetAvailability,
} from './usenet-observation.js'
import { checkBlockedReason, usageText, verifyProgressText } from './usenet-review.js'
import { formatBytes, seasonLabel } from './utils.js'

// ── The store's interface ──────────────────────────────────────────────────────────────────────────────────────

/** The server's review of a bulk selection (`api.preflightDownload` with the bulk kind). */
export type PreflightPort = (
  selections: DownloadSelection[],
  refresh: boolean,
  signal: AbortSignal,
) => Promise<DownloadPreflight>

/** Usenet availability: its observation, the revision that makes every cached answer stale, and cancelling checks. */
export interface ReviewUsenetPort {
  revision(): number
  subscribe(listener: () => void): () => void
  observe: typeof observeUsenetAvailability
  /** Drops the queued checks of these rows; nobody waits for them any more. Fire and forget. */
  cancelChecks(rows: AvailabilityRow[]): void
}

export interface BulkReviewPorts {
  preflight: PreflightPort
  usenet: ReviewUsenetPort
  /** Runs `run` after `ms` milliseconds unless the returned function is called first. */
  delay(run: () => void, ms: number): () => void
}

export interface ReviewInputs {
  /** The results the review covers, captured when it opened. A new array starts the review over. */
  results: ResultItem[]
  sendRoutes: BrowserSendRoutes
  /** Release preferences are set, so their target is chosen where several releases are offered. */
  preferTarget: boolean
  /** The batch this review started, while it runs and after it finished. */
  job: DownloadJobStatus | null
  /** The batch is being started. */
  busy: boolean
}

export type ReviewViewId = 'ready' | 'unavailable'

export type BulkReviewCommand =
  /** The review's inputs, and whether it is open. Only the binding sends it. */
  | ({ type: 'sync'; open: boolean } & ReviewInputs)
  /** Puts a row in the batch or leaves it out. */
  | { type: 'include'; row: string; included: boolean }
  /** Puts every eligible row in the batch, or none. */
  | { type: 'include-all'; included: boolean }
  /** Picks a row's release, by its index in the result. The row's protocol goes back to the release's default. */
  | { type: 'choose'; row: string; option: number }
  | { type: 'pick'; row: string; protocol: DownloadProtocol }
  /** Torrent for every eligible row, or Usenet wherever the picked release can go there and Torrent elsewhere. */
  | { type: 'pick-all'; protocol: DownloadProtocol }
  /** Shows or hides a choice row's releases. */
  | { type: 'expand'; row: string }
  | { type: 'view'; view: ReviewViewId }
  /** Accepts, or takes back, what the server's review asks to be acknowledged. */
  | { type: 'acknowledge'; what: 'whole_source' | 'disk_space'; value: boolean }
  /** Reviews again, bypassing cached provider answers; rows may be checked on Usenet once more. */
  | { type: 'refresh' }

export type RowOutcome = 'success' | 'failure' | 'pending' | 'existing' | 'partial'

/** One release's Usenet availability, as a row shows it. */
export interface UsenetLine {
  row: UsenetAvailabilityResult | undefined
  /** The availability is still being read. */
  loading: boolean
  /** How the NZB the review plans for this row was proven, when it was found through Prowlarr. */
  planned?: UsenetProof
}

/** The protocol buttons of a row; only in the download mode that lets the person choose. */
export interface MethodView {
  torrent: { checked: boolean; disabled: boolean; title: string }
  /** Null where Usenet is neither possible nor picked. */
  usenet: { checked: boolean; disabled: boolean; title: string } | null
}

export interface OptionView {
  index: number
  release: Release
  checked: boolean
  size: string
  usenet: UsenetLine | null
}

/** A row the batch can send. */
export interface ReadyRow {
  id: string
  title: string
  season: string
  part: string
  included: boolean
  /** The release the row sends; null while the person has yet to choose one. */
  release: Release | null
  /** "Current → selected (delta)"; null while no release is chosen. `local` is null when nothing is held. */
  sizes: { local: string | null; size: string; delta: string | null } | null
  method: MethodView | null
  usenet: UsenetLine | null
  /** The server's review skips the row. */
  skipped: boolean
  /** Warnings under the row, in order. */
  notes: string[]
  /** Several releases are offered, and the person picks one. */
  choice: {
    count: number
    chosen: boolean
    pending: boolean
    expanded: boolean
    options: OptionView[]
    note: string
  } | null
  outcome: { status: RowOutcome | null; protocols: DownloadProtocol[] }
}

/** A row nothing can send right now. */
export interface BlockedRow {
  id: string
  title: string
  season: string
  part: string
  /** The row was chosen for Usenet before its source became unavailable; it can be left out of the batch. */
  exclusion: { included: boolean } | null
  sources: { label: string; title: string }
  usenet: UsenetLine[]
}

/** A selected row the server's review will skip, with its reason. */
export interface SkippedRow {
  id: string
  title: string
  season: string
  reason: string
}

export interface BulkReviewView {
  open: boolean
  /** No pick can change: the batch is being started, runs, or ran. */
  locked: boolean
  stage: 'review' | 'sending' | 'finished'
  /** Settled and total units while the batch runs. */
  progress: { settled: number; total: number } | null
  view: ReviewViewId
  /** Eligible rows, and the unavailable count (null when there is none to show). */
  counts: { eligible: number; unavailable: number | null }
  /** The download mode lets the person pick each row's protocol. */
  methodChoice: boolean
  /** Which presets can be used now. */
  presets: { torrent: boolean; usenet: boolean; include: boolean }
  /** Usenet availability is looked up and shown. */
  usenetShown: boolean
  notices: { refreshing: boolean; checks: string | null; usage: string | null; error: string | null }
  /** Refresh review is offered; it is disabled while locked. */
  refresh: boolean
  /** Shown when there is no eligible row. */
  emptyText: string
  ready: ReadyRow[]
  blocked: BlockedRow[]
  skipped: SkippedRow[]
  /** What the batch will send, for the plan summary. */
  plan: {
    selectionCount: number
    preflight: DownloadPreflight | null
    error: string | null
    checking: boolean
    finished: boolean
    wholeSource: boolean
    diskSpace: boolean
  }
  /** Why the batch cannot start yet; empty once it ran. */
  footer: { pendingChoices: number; unavailableChoices: number; skipped: number } | null
  start: { disabled: boolean; title: string; units: number }
  /** What the start button confirms, when it can. */
  confirmation: { planId: string; acknowledge: { whole_source?: boolean; disk_space?: boolean } } | null
}

export interface BulkReview {
  subscribe: (listener: () => void) => () => void
  /** The same object until something changed. */
  getSnapshot: () => BulkReviewView
  /** Stable for the store's lifetime. */
  dispatch: (command: BulkReviewCommand) => void
  /** The dialog went away: stops every observation and request. Safe to call more than once. */
  dispose: () => void
}

// ── Sorting the wanted parts ───────────────────────────────────────────────────────────────────────────────────

interface IndexedRelease {
  index: number
  release: Release
}

interface ReviewGroup {
  id: string
  result: ResultItem
  part: string
  options: IndexedRelease[]
}

interface Review {
  ready: ReviewGroup[]
  blocked: ReviewGroup[]
}

type Rows = Readonly<Record<string, UsenetAvailabilityResult>>

/** The availability row of one release option, as the observation keys it. */
const optionRef = (result: ResultItem, option: IndexedRelease): AvailabilityRow => ({
  key: result.key,
  release: option.index,
  identity: releaseIdentity(option.release),
})

/**
 * Whether a review can offer Usenet for a release: a proven copy is known, or a file-list search through Prowlarr
 * can still look for one. Bulk download sends season files, which a split season's send route keeps off Usenet.
 */
function usenetEligibility(rows: Rows | null, routes: BrowserSendRoutes) {
  return (result: ResultItem, option: IndexedRelease): boolean => {
    if (!rows) return false
    const { usenet } = routes.release(result, option.release, rows[rowId(optionRef(result, option))])
    return usenet.sendable || usenet.pending
  }
}

/** Sorts every wanted season or cour into what can be sent now and what cannot. */
function buildReview(
  results: ResultItem[],
  usenetEligible: (result: ResultItem, option: IndexedRelease) => boolean,
  routes: BrowserSendRoutes,
): Review {
  const ready: ReviewGroup[] = []
  const blocked: ReviewGroup[] = []
  for (const result of results)
    for (const part of wantedParts(result)) {
      const group = { id: `${result.key}::${part.part || 'all'}`, result, part: part.part, options: part.options }
      const torrent = group.options.some(option => routes.release(result, option.release, undefined).torrent.open)
      if (torrent || group.options.some(option => usenetEligible(result, option))) ready.push(group)
      else blocked.push(group)
    }
  return { ready, blocked }
}

/** Review rows read like the library: by title, then season, then cour. */
function byTitleSeasonPart(a: ReviewGroup, b: ReviewGroup): number {
  return (
    a.result.title.localeCompare(b.result.title, undefined, { sensitivity: 'base' }) ||
    (a.result.season || 0) - (b.result.season || 0) ||
    a.part.localeCompare(b.part)
  )
}

// ── Which rows the server is asked to check ────────────────────────────────────────────────────────────────────

/** What this review already asked the server to check. A row is asked for once. */
interface VerifyLedger {
  requested: Readonly<Record<string, AvailabilityRow>>
}

interface VerifyPlan {
  /** Rows to send in `verify`. */
  verify: AvailabilityRow[]
  /** Rows whose requested check is no longer wanted, to send in `cancel_verify`. */
  cancel: AvailabilityRow[]
}

const EMPTY_LEDGER: VerifyLedger = { requested: {} }
const EMPTY_PLAN: VerifyPlan = { verify: [], cancel: [] }

/**
 * `wanted` are the rows chosen for Usenet right now. A row is verified when it still needs a search or a check and
 * this review has not asked for it before, so a check that proved nothing is not repeated. A requested check that
 * is still running for a row no longer chosen for Usenet is cancelled.
 */
function planVerification(ledger: VerifyLedger, wanted: readonly AvailabilityRow[], rows: Rows): VerifyPlan {
  const chosen = new Set(wanted.map(rowId))
  return {
    verify: wanted.filter(row => !(rowId(row) in ledger.requested) && awaitsCheck(rows[rowId(row)])),
    cancel: Object.entries(ledger.requested)
      .filter(([id]) => !chosen.has(id) && rows[id]?.refreshing === true)
      .map(([, row]) => row),
  }
}

/** The ledger after the server received these rows. A cancelled row is forgotten, so choosing it again asks again. */
function recordVerification(ledger: VerifyLedger, sent: Partial<VerifyPlan>): VerifyLedger {
  if (!sent.verify?.length && !sent.cancel?.length) return ledger
  const requested = { ...ledger.requested }
  for (const row of sent.verify || []) requested[rowId(row)] = row
  for (const row of sent.cancel || []) delete requested[rowId(row)]
  return { requested }
}

/** The chosen rows whose check is about to be requested or still runs. The review waits for them. */
function checksInProgress(ledger: VerifyLedger, wanted: readonly AvailabilityRow[], rows: Rows, plan: VerifyPlan) {
  const planned = new Set(plan.verify.map(rowId))
  return wanted.filter(row => {
    const id = rowId(row)
    return planned.has(id) || (id in ledger.requested && rows[id]?.refreshing === true)
  }).length
}

/** Every check this review started that may still be queued, named when the review closes. */
function openChecks(ledger: VerifyLedger, rows: Rows, plan: VerifyPlan): AvailabilityRow[] {
  const open = new Map(plan.verify.map(row => [rowId(row), row]))
  for (const [id, row] of Object.entries(ledger.requested)) if (rows[id]?.refreshing === true) open.set(id, row)
  return [...open.values()]
}

/** How the NZB planned for a row was proven, when it was found through Prowlarr. */
function plannedProof(preflight: DownloadPreflight | null, row: { key: string; release: number }) {
  return preflight?.units.find(
    unit =>
      unit.provider === 'prowlarr' &&
      unit.selections.some(selection => selection.key === row.key && selection.release === row.release),
  )?.proof
}

// ── Implementation ─────────────────────────────────────────────────────────────────────────────────────────────

const PREFLIGHT_DEBOUNCE_MS = 300
const NO_ROWS: Rows = {}
const UNAVAILABLE_USENET = 'Selected Usenet source is unavailable. Choose Torrent or exclude this release.'

const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback)

function outcomeOf(row: SubmissionRow | undefined): RowOutcome | null {
  if (!row) return null
  if (row.status === 'added') return 'success'
  if (row.status === 'failed') return 'failure'
  return row.status
}

export function createBulkReview(ports: BulkReviewPorts, initial: ReviewInputs): BulkReview {
  let inputs = initial
  let open = false
  let revision = ports.usenet.revision()

  // The person's picks. No `enabled` entry means the row is in the batch.
  let selected: Record<string, number> = {}
  let enabled: Record<string, boolean> = {}
  let protocols: Record<string, DownloadProtocol> = {}
  let expanded: Record<string, boolean> = {}
  let view: ReviewViewId = 'ready'
  /** Rows that received their default pick; a row the review gains later gets its own. */
  let seeded = new Set<string>()
  /** The results the picks belong to. */
  let pickedFor: ResultItem[] | null = null

  // Usenet observation.
  let observed: (AvailabilitySnapshot & { signature: string }) | null = null
  let ledger = EMPTY_LEDGER
  /** Rows to verify or cancel that the server has not received yet; the next observation carries them. */
  let unsent = EMPTY_PLAN
  let sends = 0
  let retry = 0
  let forceObservation = false
  let observation: { key: string; controller: AbortController | null } | null = null
  let lastPlan = ''

  // The server's review.
  let preflight: { signature: string; value: DownloadPreflight } | null = null
  let failure: { signature: string; message: string } | null = null
  let wholeSource = false
  let diskSpace = false
  let forcePreflight = false
  let preflightRun: { key: string; stop: () => void } | null = null

  const listeners = new Set<() => void>()
  let snapshot: BulkReviewView | null = null
  let disposed = false

  // Derivations, each kept until what it reads changes.
  let candidatesMemo: { results: ResultItem[]; routes: BrowserSendRoutes; value: Review } | null = null
  /** Every wanted part a torrent or a Usenet lookup could send, before any availability is known. */
  const candidates = () => {
    const { results, sendRoutes: routes } = inputs
    if (candidatesMemo?.results !== results || candidatesMemo.routes !== routes)
      candidatesMemo = {
        results,
        routes,
        value: buildReview(results, (_result, { release }) => routes.usenetSearchable(release), routes),
      }
    return candidatesMemo.value
  }
  let usenetMemo: { candidates: Review; value: DownloadSelection[] } | null = null
  /** The rows whose Usenet availability is observed. */
  const usenetSelections = (): DownloadSelection[] => {
    if (!inputs.sendRoutes.usenetReady) return []
    const current = candidates()
    if (usenetMemo?.candidates !== current) {
      const rows = new Map<string, DownloadSelection>()
      for (const group of current.ready)
        for (const option of group.options)
          if (inputs.sendRoutes.usenetSearchable(option.release)) {
            const ref = optionRef(group.result, option)
            rows.set(rowKey(ref), ref)
          }
      usenetMemo = { candidates: current, value: [...rows.values()] }
    }
    return usenetMemo.value
  }
  const availabilitySignature = () => JSON.stringify([revision, usenetSelections()])
  /** The observed availability, while it belongs to the rows and revision it was observed for. */
  const availability = () => (observed?.signature === availabilitySignature() ? observed : null)
  const rows = () => availability()?.rows ?? NO_ROWS
  let eligibleMemo: {
    rows: Rows | null
    routes: BrowserSendRoutes
    value: ReturnType<typeof usenetEligibility>
  } | null = null
  const eligible = () => {
    const current = availability()?.rows ?? null
    if (eligibleMemo?.rows !== current || eligibleMemo.routes !== inputs.sendRoutes)
      eligibleMemo = { rows: current, routes: inputs.sendRoutes, value: usenetEligibility(current, inputs.sendRoutes) }
    return eligibleMemo.value
  }
  let reviewMemo: { results: ResultItem[]; eligible: unknown; value: Review } | null = null
  /** The wanted parts sorted by what can be sent with the availability known now. */
  const sorted = () => {
    const test = eligible()
    if (reviewMemo?.results !== inputs.results || reviewMemo.eligible !== test)
      reviewMemo = {
        results: inputs.results,
        eligible: test,
        value: buildReview(inputs.results, test, inputs.sendRoutes),
      }
    return reviewMemo.value
  }

  const included = (group: ReviewGroup) => enabled[group.id] !== false
  const pickedOption = (group: ReviewGroup) =>
    group.options.find(option => option.index === selected[group.id]) || group.options[0]
  const protocolFor = (group: ReviewGroup, option: IndexedRelease): DownloadProtocol =>
    inputs.sendRoutes.release(
      group.result,
      option.release,
      rows()[rowId(optionRef(group.result, option))],
      protocols[group.id],
    ).protocol
  /** What the batch sends: every included eligible row with a release picked. */
  const selections = (): DownloadSelection[] =>
    sorted()
      .ready.filter(group => included(group) && selected[group.id] !== undefined)
      .map(group => {
        const option = pickedOption(group)
        return { ...optionRef(group.result, option), protocol: protocolFor(group, option) }
      })
  /** Rows chosen for Usenet whose source is no longer available. */
  const unavailableChoices = () =>
    candidates().ready.filter(
      group =>
        included(group) &&
        selected[group.id] !== undefined &&
        protocols[group.id] === 'usenet' &&
        !eligible()(group.result, pickedOption(group)),
    )
  const locked = () => inputs.busy || Boolean(inputs.job)
  const checksActive = () => open && inputs.sendRoutes.usenetReady && !inputs.job
  /** The rows chosen for Usenet right now. */
  const usenetRows = (): AvailabilityRow[] =>
    selections()
      .filter(selection => selection.protocol === 'usenet')
      .map(({ key, release, identity }) => ({ key, release, identity }))
  const verification = () => (checksActive() ? planVerification(ledger, usenetRows(), rows()) : EMPTY_PLAN)
  const checks = () => (checksActive() ? checksInProgress(ledger, usenetRows(), rows(), verification()) : 0)
  const preflightSignature = () => JSON.stringify([revision, selections()])
  const currentPreflight = () => (preflight?.signature === preflightSignature() ? preflight.value : null)
  const currentError = () => (failure?.signature === preflightSignature() ? failure.message : null)

  // ── Effects ──

  /** The default picks: a lone release, or the preferred target where preferences name one. */
  const seed = (groups: ReviewGroup[]) => {
    const fresh = groups.filter(group => !seeded.has(group.id))
    if (!fresh.length) return
    const next = { ...selected }
    for (const group of fresh) {
      seeded.add(group.id)
      const option =
        group.options.length === 1
          ? group.options[0]
          : inputs.preferTarget
            ? group.options.find(({ release }) => release.target)
            : undefined
      if (option) next[group.id] = option.index
    }
    selected = next
  }

  /** A review that opens, or switches to other results, starts with fresh picks. */
  const resetPicks = () => {
    selected = {}
    enabled = {}
    protocols = {}
    expanded = {}
    seeded = new Set()
    const { ready, blocked } = candidates()
    seed(ready)
    view = ready.length || !blocked.length ? 'ready' : 'unavailable'
  }

  const stopObservation = () => {
    observation?.controller?.abort()
    observation = null
  }

  /** Observes the availability again whenever what it is observed for changes, as an effect with these deps would. */
  const reconcileObservation = () => {
    const selectionsNow = usenetSelections()
    const signature = availabilitySignature()
    const enabledNow = inputs.sendRoutes.usenetReady
    const paused = Boolean(inputs.job)
    const key = JSON.stringify([open, signature, enabledNow, retry, paused, sends])
    if (observation?.key === key) return
    stopObservation()
    observation = { key, controller: null }
    if (!open) {
      forceObservation = false
      return
    }
    if (!enabledNow || !selectionsNow.length || paused) return
    const controller = new AbortController()
    observation.controller = controller
    const refresh = forceObservation
    forceObservation = false
    const work = unsent
    const without = (list: AvailabilityRow[], sent: AvailabilityRow[]) => list.filter(row => !sent.includes(row))
    void ports.usenet
      .observe(selectionsNow, {
        refresh,
        verify: work.verify,
        cancelVerify: work.cancel,
        signal: controller.signal,
        initial: availability(),
        onRequested: sent => {
          unsent = { verify: without(unsent.verify, sent.verify), cancel: without(unsent.cancel, sent.cancel) }
          ledger = recordVerification(ledger, sent)
          update()
        },
        onSnapshot: next => {
          if (controller.signal.aborted || availabilitySignature() !== signature) return
          observed = { ...next, signature }
          update()
        },
      })
      .then(() => {
        if (controller.signal.aborted) return
        // A request that failed is not repeated on its own: its rows count as asked for until the review is refreshed.
        const lost = work.verify.filter(row => unsent.verify.includes(row))
        if (!lost.length) return
        unsent = { verify: without(unsent.verify, lost), cancel: unsent.cancel }
        ledger = recordVerification(ledger, { verify: lost })
        update()
      })
  }

  /** Sends the rows chosen for Usenet that still need a check, and cancels checks no longer wanted. */
  const reconcileChecks = () => {
    const plan = verification()
    const key = plan.verify.length || plan.cancel.length ? JSON.stringify(plan) : ''
    if (key === lastPlan) return
    lastPlan = key
    if (!key) return
    unsent = plan
    sends++
  }

  const stopReview = () => {
    preflightRun?.stop()
    preflightRun = null
  }

  /** Reviews the selection again shortly after it settles, unless the batch already ran or Usenet checks run. */
  const reconcilePreflight = () => {
    const { busy, job } = inputs
    const hold = checks() > 0
    const signature = preflightSignature()
    const key = JSON.stringify([
      open,
      signature,
      retry,
      busy,
      job ? (job.finished ? 'finished' : 'running') : null,
      hold,
    ])
    if (preflightRun?.key === key) return
    stopReview()
    preflightRun = { key, stop: () => {} }
    if (!open) {
      forcePreflight = false
      return
    }
    if (busy || job?.finished) return
    preflight = null
    failure = null
    wholeSource = false
    diskSpace = false
    if (hold) return
    const controller = new AbortController()
    const cancelTimer = ports.delay(() => {
      const refresh = forcePreflight
      forcePreflight = false
      ports
        .preflight(selections(), refresh, controller.signal)
        .then(value => {
          if (controller.signal.aborted) return
          preflight = { signature, value }
          update()
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return
          failure = { signature, message: errorText(error, 'Could not check downloads') }
          update()
        })
    }, PREFLIGHT_DEBOUNCE_MS)
    preflightRun.stop = () => {
      controller.abort()
      cancelTimer()
    }
  }

  const reconcile = () => {
    if (open && !locked()) seed(candidates().ready)
    reconcileChecks()
    reconcileObservation()
    reconcilePreflight()
  }

  let updating = false
  let again = false
  /** Brings every effect in line with the state, then tells the listeners. Re-entrant calls run after this one. */
  function update() {
    if (disposed) return
    if (updating) {
      again = true
      return
    }
    updating = true
    try {
      do {
        again = false
        reconcile()
      } while (again)
    } finally {
      updating = false
    }
    snapshot = null
    for (const listener of [...listeners]) listener()
  }

  const stopRevision = ports.usenet.subscribe(() => {
    revision = ports.usenet.revision()
    update()
  })

  // ── Commands ──

  const sync = (next: Extract<BulkReviewCommand, { type: 'sync' }>) => {
    const wasOpen = open
    const { type: _sync, open: nextOpen, ...nextInputs } = next
    inputs = nextInputs
    open = nextOpen
    // Protocol picks belong to the mode that lets the person choose; another mode decides every row's protocol.
    if (inputs.sendRoutes.mode !== 'choose') protocols = {}
    if (wasOpen && !open) {
      // Closing the review stops the checks nobody waits for any more.
      ports.usenet.cancelChecks(openChecks(ledger, rows(), unsent))
      unsent = EMPTY_PLAN
      ledger = EMPTY_LEDGER
      lastPlan = ''
    }
    // A review that is reopened on its running batch keeps the picks it was started with.
    if (open && pickedFor !== inputs.results) {
      if (!locked()) resetPicks()
      pickedFor = inputs.results
    }
    if (!open) pickedFor = null
    update()
  }

  const dispatch = (command: BulkReviewCommand) => {
    if (disposed) return
    if (command.type === 'sync') return sync(command)
    if (command.type === 'expand') {
      expanded = { ...expanded, [command.row]: !expanded[command.row] }
      return update()
    }
    if (command.type === 'view') {
      view = command.view
      return update()
    }
    if (command.type === 'acknowledge') {
      if (command.what === 'whole_source') wholeSource = command.value
      else diskSpace = command.value
      return update()
    }
    if (locked()) return
    const ready = sorted().ready
    switch (command.type) {
      case 'include':
        enabled = { ...enabled, [command.row]: command.included }
        break
      case 'include-all':
        // Check all puts the eligible rows in the batch and leaves an excluded unavailable choice out. Uncheck all
        // also takes out rows whose availability is still unknown, so none comes back checked once it arrives.
        enabled = {
          ...enabled,
          ...Object.fromEntries(
            (command.included ? ready : candidates().ready).map(group => [group.id, command.included]),
          ),
        }
        break
      case 'choose': {
        selected = { ...selected, [command.row]: command.option }
        protocols = { ...protocols }
        delete protocols[command.row]
        break
      }
      case 'pick':
        if (inputs.sendRoutes.mode !== 'choose') return
        protocols = { ...protocols, [command.row]: command.protocol }
        break
      case 'pick-all': {
        if (inputs.sendRoutes.mode !== 'choose') return
        const test = eligible()
        protocols = Object.fromEntries(
          ready.map(group => [
            group.id,
            command.protocol === 'usenet' && test(group.result, pickedOption(group)) ? 'usenet' : 'torrent',
          ]),
        )
        break
      }
      case 'refresh':
        forceObservation = true
        unsent = EMPTY_PLAN
        ledger = EMPTY_LEDGER
        lastPlan = ''
        forcePreflight = true
        preflight = null
        failure = null
        wholeSource = false
        diskSpace = false
        retry++
        break
    }
    update()
  }

  // ── The snapshot ──

  const usenetLine = (group: ReviewGroup, option: IndexedRelease, planned?: DownloadPreflight | null): UsenetLine => ({
    row: rows()[rowId(optionRef(group.result, option))],
    loading: Boolean(availability()?.loading),
    ...(planned !== undefined
      ? { planned: plannedProof(planned, { key: group.result.key, release: option.index }) }
      : {}),
  })

  const build = (): BulkReviewView => {
    const routes = inputs.sendRoutes
    const { job, busy } = inputs
    const isLocked = locked()
    const finished = Boolean(job?.finished)
    const current = sorted()
    const test = eligible()
    const shown = availability()
    const usenetShown = routes.usenetReady
    const pre = currentPreflight()
    const error = currentError()
    const chosen = selections()
    const unavailable = new Set(unavailableChoices().map(group => group.id))
    const checkCount = checks()
    const usenetChecking =
      usenetShown &&
      usenetSelections().length > 0 &&
      (!shown || shown.loading || Object.values(shown.rows).some(row => row.refreshing))
    const asked = Object.keys(ledger.requested).length > 0
    const usage = checkCount > 0 || asked ? usageText(shown?.usage) : null
    const serverBlocked = pre?.blocked || []
    const blockReasons = new Map(serverBlocked.map(row => [rowKey(row), row.reason]))
    const outcomes = job ? jobResult(job).rows : null

    const outcomeFor = (group: ReviewGroup) => {
      const index = selected[group.id] ?? group.options[0].index
      const row = outcomes?.find(entry => entry.key === group.result.key && entry.release === index)
      const status = !outcomes || !included(group) || selected[group.id] === undefined ? null : outcomeOf(row)
      return { status, protocols: row?.protocols || [] }
    }

    const methodFor = (group: ReviewGroup, option: IndexedRelease): MethodView | null => {
      if (routes.mode !== 'choose') return null
      const protocol = protocolFor(group, option)
      const torrentOpen = routes.release(group.result, option.release, undefined).torrent.open
      const usenetOk = test(group.result, option)
      return {
        torrent: {
          checked: protocol === 'torrent',
          disabled: isLocked || !torrentOpen,
          title: option.release.torrent_available
            ? 'Send to qBittorrent'
            : torrentOpen
              ? 'Find on the private tracker through Prowlarr and send to qBittorrent'
              : 'No magnet available (private tracker)',
        },
        usenet:
          usenetOk || protocol === 'usenet'
            ? {
                checked: protocol === 'usenet',
                disabled: isLocked || !usenetOk,
                title: !usenetOk
                  ? 'The selected Usenet source is unavailable. Choose Torrent or exclude this release.'
                  : awaitsCheck(rows()[rowId(optionRef(group.result, option))])
                    ? 'Search and check Usenet for this release, and send it to SABnzbd when a copy is found'
                    : 'Send to SABnzbd (whole Usenet source)',
              }
            : null,
      }
    }

    const readyRow = (group: ReviewGroup): ReadyRow => {
      const outcome = outcomeFor(group)
      const part = seasonPart(group.result, group.part)
      // Undefined when the size of the part's files is not known: it is shown as unknown, with no size change.
      const localSize = part?.localSize
      const local = localSize === undefined ? 'Unknown' : formatBytes(localSize) || null
      const base = {
        id: group.id,
        title: group.result.title,
        season: seasonLabel(group.result),
        part: group.part,
        included: included(group),
        outcome,
      }
      if (group.options.length > 1) {
        const chosenOption = group.options.find(({ index }) => index === selected[group.id]) || null
        return {
          ...base,
          release: chosenOption?.release ?? null,
          sizes: chosenOption
            ? {
                local,
                size: formatBytes(chosenOption.release.size) || 'Unknown',
                delta: null,
              }
            : null,
          method: chosenOption ? methodFor(group, chosenOption) : null,
          usenet: usenetShown && chosenOption ? usenetLine(group, chosenOption, pre) : null,
          skipped: false,
          notes: unavailable.has(group.id) ? [UNAVAILABLE_USENET] : [],
          choice: {
            count: group.options.length,
            chosen: chosenOption !== null,
            pending: included(group) && chosenOption === null,
            expanded: expanded[group.id] === true,
            options: group.options.map(option => ({
              index: option.index,
              release: option.release,
              checked: selected[group.id] === option.index,
              size: formatBytes(option.release.size) || 'Unknown size',
              usenet: usenetShown ? usenetLine(group, option) : null,
            })),
            // A part's notes are its own; only the unnamed part, the whole season, can take the season's.
            note:
              part?.notes ||
              (!group.part && group.result.notes && group.result.notes !== '-' ? group.result.notes : undefined) ||
              'No release note provided.',
          },
        }
      }
      const option = pickedOption(group)
      const { release } = option
      const delta = release.size && localSize ? release.size - localSize : 0
      const reason = blockReasons.get(rowKey({ key: group.result.key, release: option.index }))
      const usenet = usenetShown ? usenetLine(group, option, pre) : null
      const notes: string[] = []
      if (!outcome.status) {
        // A check the daily limit held back already says so in the availability line.
        if (reason !== undefined && reason !== checkBlockedReason(rows()[rowId(optionRef(group.result, option))]))
          notes.push(reason)
        if (unavailable.has(group.id)) notes.push(UNAVAILABLE_USENET)
      }
      return {
        ...base,
        release,
        sizes: {
          local,
          size: formatBytes(release.size) || 'Unknown',
          delta: delta ? `${delta > 0 ? '+' : '−'}${formatBytes(Math.abs(delta))}` : null,
        },
        method: methodFor(group, option),
        usenet,
        skipped: reason !== undefined,
        notes,
        choice: null,
      }
    }

    const blockedRow = (group: ReviewGroup): BlockedRow => {
      const groups = group.options.map(({ release }) => release.releaseGroup).join(' · ')
      return {
        id: group.id,
        title: group.result.title,
        season: seasonLabel(group.result),
        part: group.part,
        exclusion:
          protocols[group.id] === 'usenet' && selected[group.id] !== undefined ? { included: included(group) } : null,
        sources: { label: group.options.length ? `Private: ${groups}` : 'No public magnet available', title: groups },
        usenet: usenetShown ? group.options.map(option => usenetLine(group, option)) : [],
      }
    }

    const skipped = serverBlocked.flatMap(row => {
      const item = inputs.results.find(entry => entry.key === row.key)
      return item ? [{ id: rowKey(row), title: item.title, season: seasonLabel(item), reason: row.reason }] : []
    })
    const pendingChoices = current.ready.filter(
      group => group.options.length > 1 && included(group) && selected[group.id] === undefined,
    ).length
    const units = (pre?.new_torrents || 0) + (pre?.new_nzbs || 0)
    const checking = !pre && !error && !job
    const startDisabled =
      busy ||
      checking ||
      !pre ||
      chosen.length === 0 ||
      units === 0 ||
      pendingChoices > 0 ||
      unavailable.size > 0 ||
      (pre.requires_whole_ack === true && !wholeSource) ||
      (pre.requires_space_ack === true && !diskSpace)

    return {
      open,
      locked: isLocked,
      stage: job && !job.finished ? 'sending' : finished ? 'finished' : 'review',
      progress: job && !job.finished ? jobProgress(job) : null,
      view,
      counts: {
        eligible: current.ready.length,
        unavailable:
          current.blocked.length > 0 || serverBlocked.length > 0
            ? Math.max(current.blocked.length, serverBlocked.length)
            : null,
      },
      methodChoice: routes.mode === 'choose',
      presets: {
        include: !isLocked,
        torrent: !isLocked && current.ready.length > 0,
        usenet: !isLocked && current.ready.some(group => group.options.some(option => test(group.result, option))),
      },
      usenetShown,
      notices: {
        refreshing: usenetChecking && checkCount === 0,
        checks: checkCount > 0 ? verifyProgressText(checkCount) : null,
        usage,
        error: shown?.error ?? null,
      },
      refresh: !finished,
      emptyText: usenetChecking
        ? 'Checking whether these upgrades are available on Usenet…'
        : 'No eligible upgrades in this scope. Change the review scope to check other library titles.',
      ready: [...current.ready].sort(byTitleSeasonPart).map(readyRow),
      blocked: [...current.blocked].sort(byTitleSeasonPart).map(blockedRow),
      skipped,
      plan: { selectionCount: chosen.length, preflight: pre, error, checking, finished, wholeSource, diskSpace },
      footer: job ? null : { pendingChoices, unavailableChoices: unavailable.size, skipped: serverBlocked.length },
      start: {
        disabled: startDisabled,
        units,
        title: unavailable.size
          ? 'Choose another method or exclude unavailable Usenet choices'
          : !pre
            ? 'Waiting for the review to finish'
            : units === 0
              ? 'Nothing new to send'
              : 'Start the download batch',
      },
      confirmation:
        pre && !startDisabled
          ? {
              planId: pre.plan_id,
              acknowledge: { whole_source: wholeSource || undefined, disk_space: diskSpace || undefined },
            }
          : null,
    }
  }

  return {
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => (snapshot ??= build()),
    dispatch,
    dispose: () => {
      if (disposed) return
      if (open) ports.usenet.cancelChecks(openChecks(ledger, rows(), unsent))
      disposed = true
      stopRevision()
      stopObservation()
      stopReview()
      listeners.clear()
    },
  }
}
