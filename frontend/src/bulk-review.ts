import {
  defaultOption,
  identityOf,
  matchesPick,
  mayUseUsenet,
  outdatedPicks,
  planPick,
  planRows,
  samePick,
  type PlanChanges,
  type PlanOption,
  type PlanPick,
  type PlanPicks,
  type PlanRow,
} from './upgrade-plan.js'
import {
  jobResult,
  type DownloadJobStatus,
  type DownloadPreflight,
  type DownloadProtocol,
  type DownloadSelection,
  type SubmissionRow,
} from '../../shared/download-contracts.js'
import { withCuts } from '../../shared/episode-cuts.js'
import { cardKey, rowKey } from '../../shared/ids.js'
import { seasonPart } from '../../shared/season-parts.js'
import type { UsenetAvailabilityResult, UsenetProof } from '../../shared/usenet-contracts.js'
import { jobProgress } from './bulk-operation.js'
import { cutsView, type CutsView } from './episode-cuts.js'
import { awaitsCheck, torrentPrivate, type BrowserSendRoutes, type ReleaseSendRoute } from './send-routes.js'
import type { Release, ResultItem } from './types.js'
import {
  availabilityKey as rowId,
  type AvailabilityRow,
  type AvailabilitySnapshot,
  type observeUsenetAvailability,
} from './usenet-observation.js'
import { checkBlockedReason, usageText, verifyProgressText } from './usenet-review.js'
import { formatBytes, sameValues, seasonLabel } from './utils.js'
import { byTitleSeasonPart } from '../../shared/library-order.js'
import type { UsenetReason } from '../../shared/send-routes.js'

export type PreflightPort = (
  selections: DownloadSelection[],
  refresh: boolean,
  signal: AbortSignal,
) => Promise<DownloadPreflight>

export interface ReviewUsenetPort {
  revision(): number
  subscribe(listener: () => void): () => void
  observe: typeof observeUsenetAvailability
  cancelChecks(rows: AvailabilityRow[]): void
}

export interface Submission {
  job: DownloadJobStatus | null
  busy: boolean
}

export interface SubmissionPort {
  get(): Submission
  subscribe(listener: () => void): () => void
}

export interface BulkReviewPorts {
  save(changes: PlanChanges): void
  preflight: PreflightPort
  usenet: ReviewUsenetPort
  submission: SubmissionPort
  delay(run: () => void, ms: number): () => void
}

export interface ReviewInputs {
  picks: PlanPicks
  /** Only these rows are shown; undefined shows every upgrade in the results. */
  listed?: PlanPicks
  results: ResultItem[]
  library: ResultItem[]
  sendRoutes: BrowserSendRoutes
  preferTarget: boolean
}

export type ReviewViewId = 'ready' | 'unavailable'

export type BulkReviewCommand =
  | ({ type: 'sync'; open: boolean } & ReviewInputs)
  | { type: 'include'; row: string; included: boolean }
  | { type: 'include-rows'; rows: string[]; included: boolean }
  | { type: 'forget'; rows: string[] }
  | { type: 'choose'; row: string; option: number }
  | { type: 'pick'; row: string; protocol: DownloadProtocol }
  | { type: 'cuts'; row: string; files: string[] }
  | { type: 'pick-all'; protocol: DownloadProtocol }
  | { type: 'expand'; row: string }
  | { type: 'view'; view: ReviewViewId }
  | { type: 'acknowledge'; what: 'whole_source' | 'disk_space'; value: boolean }
  | { type: 'refresh' }

export type RowOutcome = 'success' | 'failure' | 'pending' | 'existing' | 'partial'

export interface UsenetLine {
  row: UsenetAvailabilityResult | undefined
  loading: boolean
  planned?: UsenetProof
}

export interface MethodView {
  torrent: { checked: boolean; disabled: boolean; title: string }
  usenet: { checked: boolean; disabled: boolean; title: string } | null
}

export interface OptionView {
  index: number
  release: Release
  checked: boolean
  size: string
  usenet: UsenetLine | null
}

export interface ReadyRow {
  titleKey: string
  image: string | null
  current: string
  needsAttention: boolean
  id: string
  title: string
  season: string
  part: string
  included: boolean
  release: Release | null
  sizes: { local: string | null; size: string; delta: string | null } | null
  method: MethodView | null
  cuts: CutsView | null
  usenet: UsenetLine | null
  skipped: boolean
  notes: string[]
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

export interface BlockedRow {
  titleKey: string
  id: string
  title: string
  season: string
  part: string
  exclusion: { included: boolean; usenet: boolean } | null
  sources: { label: string; title: string }
  usenet: UsenetLine[]
}

export interface SkippedRow {
  titleKey: string
  id: string
  title: string
  season: string
  reason: string
}

export interface BulkReviewView {
  outdated: { id: string; label: string }[]
  open: boolean
  locked: boolean
  stage: 'review' | 'sending' | 'finished'
  progress: { settled: number; total: number } | null
  view: ReviewViewId
  counts: { eligible: number; unavailable: number | null }
  methodChoice: boolean
  presets: { torrent: boolean; usenet: boolean }
  notices: { refreshing: boolean; checks: string | null; usage: string | null; error: string | null }
  refresh: boolean
  emptyText: string
  ready: ReadyRow[]
  blocked: BlockedRow[]
  skipped: SkippedRow[]
  plan: {
    growth: number | null
    selectionCount: number
    preflight: DownloadPreflight | null
    error: string | null
    checking: boolean
    finished: boolean
    wholeSource: boolean
    diskSpace: boolean
  }
  footer: { pendingChoices: number; unavailableChoices: number; skipped: number } | null
  start: { disabled: boolean; title: string }
  confirmation: { planId: string; rows: string[]; acknowledge: { whole_source?: boolean; disk_space?: boolean } } | null
}

export interface BulkReview {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => BulkReviewView
  dispatch: (command: BulkReviewCommand) => void
  renew: (this: void) => Promise<string | null>
  dispose: () => void
}

interface ReviewGroup extends PlanRow {
  result: ResultItem
}

interface Review {
  ready: ReviewGroup[]
  blocked: ReviewGroup[]
}

interface SortedReview extends Review {
  shown: Review
}

type Rows = Readonly<Record<string, UsenetAvailabilityResult>>

function memoized<Args extends readonly unknown[], Value>(derive: (...args: Args) => Value) {
  let last: { args: Args; value: Value } | null = null
  return (...args: Args): Value => {
    if (!last || !sameValues(last.args, args)) last = { args, value: derive(...args) }
    return last.value
  }
}

const optionRef = (result: ResultItem, option: PlanOption): AvailabilityRow => ({
  key: result.key,
  release: option.index,
  identity: identityOf(option.release),
})

function usenetEligibility(rows: Rows | null, routes: BrowserSendRoutes) {
  return (result: ResultItem, option: PlanOption): boolean => {
    if (!rows) return false
    const { usenet } = routes.release(result, option.release, rows[rowId(optionRef(result, option))])
    return usenet.sendable || usenet.pending
  }
}

function buildReview(
  results: ResultItem[],
  usenetEligible: (result: ResultItem, option: PlanOption) => boolean,
  routes: BrowserSendRoutes,
  listed?: PlanPicks,
): Review {
  const ready: ReviewGroup[] = []
  const blocked: ReviewGroup[] = []
  for (const result of results)
    for (const row of planRows(result)) {
      if (listed) {
        const pick = listed.get(row.id)
        if (!pick || !matchesPick(row.options, pick)) continue
      }
      const group = { ...row, result }
      const torrent = group.options.some(option => routes.release(result, option.release, undefined).torrent.open)
      if (torrent || group.options.some(option => usenetEligible(result, option))) ready.push(group)
      else blocked.push(group)
    }
  return { ready, blocked }
}

const byRowPlace = (a: ReviewGroup, b: ReviewGroup): number =>
  byTitleSeasonPart(
    { title: a.result.title, season: a.result.season, part: a.part },
    { title: b.result.title, season: b.result.season, part: b.part },
  )

function sortReview(review: Review): SortedReview {
  return {
    ...review,
    shown: { ready: [...review.ready].sort(byRowPlace), blocked: [...review.blocked].sort(byRowPlace) },
  }
}

const pickedOption = (group: ReviewGroup, selected: Readonly<Record<string, number>>) =>
  group.options.find(option => option.index === selected[group.id]) || group.options[0]

const protocolOf = (
  routes: BrowserSendRoutes,
  rows: Rows,
  protocols: Readonly<Record<string, DownloadProtocol>>,
  group: ReviewGroup,
  option: PlanOption,
): DownloadProtocol =>
  routes.release(group.result, option.release, rows[rowId(optionRef(group.result, option))], protocols[group.id])
    .protocol

function batchSelections(
  review: Review,
  selected: Readonly<Record<string, number>>,
  enabled: Readonly<Record<string, boolean>>,
  protocols: Readonly<Record<string, DownloadProtocol>>,
  cuts: Readonly<Record<string, readonly string[]>>,
  rows: Rows,
  routes: BrowserSendRoutes,
): DownloadSelection[] {
  return review.ready
    .filter(group => enabled[group.id] && selected[group.id] !== undefined)
    .map(group => {
      const option = pickedOption(group, selected)
      const protocol = protocolOf(routes, rows, protocols, group, option)
      const chosen = protocol === 'torrent' ? cuts[group.id] : undefined
      return { ...optionRef(group.result, option), protocol, ...(chosen?.length ? { cuts: [...chosen] } : {}) }
    })
}

interface VerifyLedger {
  requested: Readonly<Record<string, AvailabilityRow>>
}

interface VerifyPlan {
  verify: AvailabilityRow[]
  cancel: AvailabilityRow[]
}

const EMPTY_LEDGER: VerifyLedger = { requested: {} }
const EMPTY_PLAN: VerifyPlan = { verify: [], cancel: [] }

function planVerification(ledger: VerifyLedger, wanted: readonly AvailabilityRow[], rows: Rows): VerifyPlan {
  const chosen = new Set(wanted.map(rowId))
  return {
    verify: wanted.filter(row => !(rowId(row) in ledger.requested) && awaitsCheck(rows[rowId(row)])),
    cancel: Object.entries(ledger.requested)
      .filter(([id]) => !chosen.has(id) && rows[id]?.refreshing === true)
      .map(([, row]) => row),
  }
}

function recordVerification(ledger: VerifyLedger, sent: Partial<VerifyPlan>): VerifyLedger {
  if (!sent.verify?.length && !sent.cancel?.length) return ledger
  const requested = { ...ledger.requested }
  for (const row of sent.verify || []) requested[rowId(row)] = row
  for (const row of sent.cancel || []) delete requested[rowId(row)]
  return { requested }
}

function checksInProgress(ledger: VerifyLedger, wanted: readonly AvailabilityRow[], rows: Rows, plan: VerifyPlan) {
  const planned = new Set(plan.verify.map(rowId))
  return wanted.filter(row => {
    const id = rowId(row)
    return planned.has(id) || (id in ledger.requested && rows[id]?.refreshing === true)
  }).length
}

function openChecks(ledger: VerifyLedger, rows: Rows, plan: VerifyPlan): AvailabilityRow[] {
  const open = new Map(plan.verify.map(row => [rowId(row), row]))
  for (const [id, row] of Object.entries(ledger.requested)) if (rows[id]?.refreshing === true) open.set(id, row)
  return [...open.values()]
}

function plannedProofs(preflight: DownloadPreflight | null): ReadonlyMap<string, UsenetProof | undefined> {
  const proofs = new Map<string, UsenetProof | undefined>()
  for (const unit of preflight?.units || [])
    if (unit.provider === 'prowlarr')
      for (const selection of unit.selections) {
        const id = rowKey(selection)
        if (!proofs.has(id)) proofs.set(id, unit.proof)
      }
  return proofs
}

function submissionRows(job: DownloadJobStatus | null): ReadonlyMap<string, SubmissionRow> | null {
  if (!job) return null
  const rows = new Map<string, SubmissionRow>()
  for (const row of jobResult(job).rows) if (!rows.has(rowKey(row))) rows.set(rowKey(row), row)
  return rows
}

function resultsByKey(results: ResultItem[]): ReadonlyMap<string, ResultItem> {
  const byKey = new Map<string, ResultItem>()
  for (const result of results) if (!byKey.has(result.key)) byKey.set(result.key, result)
  return byKey
}

const without = (list: AvailabilityRow[], sent: readonly AvailabilityRow[]) => {
  if (!sent.length) return list
  const received = new Set(sent)
  return list.filter(row => !received.has(row))
}

function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => sameData(value, b[i]))
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => key in right && sameData(left[key], right[key]))
}

function keepUnchanged<Row extends { id: string }>(last: readonly Row[], next: Row[]): Row[] {
  const before = new Map(last.map(row => [row.id, row]))
  const rows = next.map(row => {
    const previous = before.get(row.id)
    return previous && sameData(previous, row) ? previous : row
  })
  return rows.length === last.length && rows.every((row, index) => row === last[index]) ? (last as Row[]) : rows
}

const PREFLIGHT_DEBOUNCE_MS = 300
const NO_ROWS: Rows = {}
const NO_SELECTIONS: DownloadSelection[] = []
const NO_PROTOCOLS: Readonly<Record<string, DownloadProtocol>> = {}
const IDLE_CHECKS = { plan: EMPTY_PLAN, count: 0 }

const CLOSED: BulkReviewView = {
  outdated: [],
  open: false,
  locked: false,
  stage: 'review',
  progress: null,
  view: 'ready',
  counts: { eligible: 0, unavailable: null },
  methodChoice: false,
  presets: { torrent: false, usenet: false },
  notices: { refreshing: false, checks: null, usage: null, error: null },
  refresh: false,
  emptyText: '',
  ready: [],
  blocked: [],
  skipped: [],
  plan: {
    growth: 0,
    selectionCount: 0,
    preflight: null,
    error: null,
    checking: false,
    finished: false,
    wholeSource: false,
    diskSpace: false,
  },
  footer: null,
  start: { disabled: true, title: '' },
  confirmation: null,
}
const USENET_ONLY_BLOCKS: Record<UsenetReason, string> = {
  episode_selection: 'Torrent only',
  split_season: 'Torrent only',
  no_usenet_copy: 'No Usenet copy',
  usenet_unchecked: 'Usenet not checked',
  sabnzbd_missing: 'Usenet unavailable',
  hash_indexer_missing: 'Usenet unavailable',
  prowlarr_usenet_missing: 'Usenet unavailable',
  private_trackers_off: 'Usenet unavailable',
  no_usenet_source: 'Usenet unavailable',
  episode_order: 'Unavailable',
  inseparable: 'Unavailable',
  inseparable_no_whole_release: 'Unavailable',
  torrent_only_mode: 'Unavailable',
}

function blockOf({ torrent, usenet }: ReleaseSendRoute): string {
  if (torrentPrivate(torrent)) return 'Private'
  return torrent.reason === 'usenet_only_mode' && usenet.reason ? USENET_ONLY_BLOCKS[usenet.reason] : 'Unavailable'
}

function blockedLabel(routes: ReleaseSendRoute[], groups: string): string {
  if (!routes.length) return 'No public magnet available'
  const [block, ...others] = new Set(routes.map(blockOf))
  if (others.length) return `Unavailable · ${groups}`
  return block === 'Private' ? `Private: ${groups}` : `${block} · ${groups}`
}

const UNAVAILABLE_USENET = 'Selected Usenet source is unavailable. Choose Torrent or exclude this release.'

const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback)

const samePlan = (a: DownloadPreflight, b: DownloadPreflight) =>
  a.new_torrents === b.new_torrents &&
  a.new_nzbs === b.new_nzbs &&
  a.existing_units === b.existing_units &&
  a.total_new_bytes === b.total_new_bytes &&
  a.unknown_bytes === b.unknown_bytes &&
  sameData(a.blocked, b.blocked)

const spaceRanOut = (before: DownloadPreflight, after: DownloadPreflight): boolean =>
  after.disk_space.some(
    ({ client, path, label, sufficient }) =>
      sufficient === false &&
      !before.disk_space.some(
        check => check.client === client && check.path === path && check.label === label && check.sufficient === false,
      ),
  )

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

  let selected: Record<string, number> = {}
  let enabled: Record<string, boolean> = {}
  let protocols: Readonly<Record<string, DownloadProtocol>> = NO_PROTOCOLS
  let cuts: Readonly<Record<string, readonly string[]>> = {}
  let expanded: Record<string, boolean> = {}
  let view: ReviewViewId = 'ready'
  let immediate = false
  let seeded = new Set<string>()
  let pickedFor: ResultItem[] | null = null
  let adopted: PlanPicks | null = null

  let observed: (AvailabilitySnapshot & { signature: string }) | null = null
  let ledger = EMPTY_LEDGER
  let unsent = EMPTY_PLAN
  let sends = 0
  let retry = 0
  let forceObservation = false
  let observation: { key: unknown[]; controller: AbortController | null } | null = null
  let lastPlan: { plan: VerifyPlan | null; key: string } = { plan: null, key: '' }

  let preflight: { signature: string; value: DownloadPreflight } | null = null
  let failure: { signature: string; message: string } | null = null
  let wholeSource = false
  let diskSpace = false
  let forcePreflight = false
  let preflightRun: { key: unknown[]; stop: () => void } | null = null

  const listeners = new Set<() => void>()
  let snapshot: BulkReviewView | null = null
  let shownBefore: BulkReviewView = CLOSED
  let previousRowInputs: unknown[] = []
  let disposed = false

  const candidatesOf = memoized((results: ResultItem[], routes: BrowserSendRoutes, listed?: PlanPicks) =>
    buildReview(results, (result, { release }) => mayUseUsenet(routes, result, release), routes, listed),
  )
  const candidates = () => candidatesOf(inputs.results, inputs.sendRoutes, inputs.listed)
  const usenetSelectionsOf = memoized((current: Review, routes: BrowserSendRoutes) => {
    const rows = new Map<string, DownloadSelection>()
    for (const group of current.ready)
      for (const option of group.options)
        if (mayUseUsenet(routes, group.result, option.release)) {
          const ref = optionRef(group.result, option)
          rows.set(rowKey(ref), ref)
        }
    return [...rows.values()]
  })
  const usenetSelections = (): DownloadSelection[] =>
    inputs.sendRoutes.usenetReady ? usenetSelectionsOf(candidates(), inputs.sendRoutes) : NO_SELECTIONS
  const signatureFor = (at: number, rows: readonly DownloadSelection[]) => JSON.stringify([at, rows])
  const availabilitySignatureOf = memoized(signatureFor)
  const availabilitySignature = () => availabilitySignatureOf(revision, usenetSelections())
  const availability = () => (observed?.signature === availabilitySignature() ? observed : null)
  const rows = () => availability()?.rows ?? NO_ROWS
  const eligibleOf = memoized(usenetEligibility)
  const eligible = () => eligibleOf(availability()?.rows ?? null, inputs.sendRoutes)
  const sortedOf = memoized(
    (
      results: ResultItem[],
      test: ReturnType<typeof usenetEligibility>,
      routes: BrowserSendRoutes,
      listed?: PlanPicks,
    ): SortedReview => sortReview(buildReview(results, test, routes, listed)),
  )
  const sorted = () => sortedOf(inputs.results, eligible(), inputs.sendRoutes, inputs.listed)
  const outdatedOf = memoized(outdatedPicks)

  const included = (group: ReviewGroup) => enabled[group.id] === true
  const picked = (group: ReviewGroup) => pickedOption(group, selected)
  const selectionsOf = memoized(batchSelections)
  const selections = () => selectionsOf(sorted(), selected, enabled, protocols, cuts, rows(), inputs.sendRoutes)
  const unavailableChoices = (test: ReturnType<typeof usenetEligibility>) =>
    candidates().ready.filter(
      group =>
        included(group) &&
        selected[group.id] !== undefined &&
        protocols[group.id] === 'usenet' &&
        !test(group.result, picked(group)),
    )
  const submitted = () => ports.submission.get()
  const locked = () => submitted().busy || Boolean(submitted().job)
  const checksActive = () => open && inputs.sendRoutes.usenetReady && !submitted().job
  const usenetRowsOf = memoized((chosen: DownloadSelection[]): AvailabilityRow[] =>
    chosen
      .filter(selection => selection.protocol === 'usenet')
      .map(({ key, release, identity }) => ({ key, release, identity })),
  )
  const checksOf = memoized((at: VerifyLedger, wanted: AvailabilityRow[], known: Rows) => {
    const plan = planVerification(at, wanted, known)
    return { plan, count: checksInProgress(at, wanted, known, plan) }
  })
  const checks = () => (checksActive() ? checksOf(ledger, usenetRowsOf(selections()), rows()) : IDLE_CHECKS)
  const reviewSignatureOf = memoized(signatureFor)
  const preflightSignature = () => reviewSignatureOf(revision, selections())
  const currentPreflight = () => (preflight?.signature === preflightSignature() ? preflight.value : null)
  const currentError = () => (failure?.signature === preflightSignature() ? failure.message : null)
  const proofsOf = memoized(plannedProofs)
  const outcomesOf = memoized(submissionRows)
  const resultsOf = memoized(resultsByKey)

  const groupsOf = ({ ready, blocked }: Review) => [...ready, ...blocked]

  /** Reads the saved picks into the rows. A row that is not picked keeps the release and method shown on it. */
  const adoptPicks = (groups: ReviewGroup[]) => {
    const { picks } = inputs
    const stale = adopted === picks ? groups.filter(group => !seeded.has(group.id)) : groups
    adopted = picks
    if (!stale.length) return
    const nextSelected = { ...selected }
    const nextProtocols = { ...protocols }
    const nextEnabled = { ...enabled }
    const nextCuts = { ...cuts }
    for (const { id, options } of stale) {
      const pick = picks.get(id)
      if (!pick || !matchesPick(options, pick)) {
        const option = seeded.has(id) ? undefined : defaultOption(options, inputs.preferTarget)
        if (option) nextSelected[id] = option.index
        nextEnabled[id] = false
      } else {
        const option = options.find(option => identityOf(option.release) === pick.identity)
        if (option) nextSelected[id] = option.index
        else delete nextSelected[id]
        if (pick.protocol && inputs.sendRoutes.mode === 'choose') nextProtocols[id] = pick.protocol
        else delete nextProtocols[id]
        if (pick.cuts) nextCuts[id] = pick.cuts
        else delete nextCuts[id]
        nextEnabled[id] = true
      }
      seeded.add(id)
    }
    if (!sameData(selected, nextSelected)) selected = nextSelected
    if (!sameData(protocols, nextProtocols)) protocols = nextProtocols
    if (!sameData(enabled, nextEnabled)) enabled = nextEnabled
    if (!sameData(cuts, nextCuts)) cuts = nextCuts
  }

  const resetRows = () => {
    selected = {}
    enabled = {}
    protocols = NO_PROTOCOLS
    cuts = {}
    seeded = new Set()
    adoptPicks(groupsOf(candidates()))
  }

  const pickOf = (group: ReviewGroup): PlanPick | null => {
    if (!included(group)) return null
    const option = group.options.find(({ index }) => index === selected[group.id])
    const protocol = inputs.sendRoutes.mode === 'choose' ? protocols[group.id] : inputs.picks.get(group.id)?.protocol
    return planPick(group.result, group, option, protocol, cuts[group.id])
  }

  const savePicks = () => {
    const changes = new Map<string, PlanPick | null>()
    for (const group of groupsOf(candidates())) {
      const saved = inputs.picks.get(group.id)
      const pick = pickOf(group)
      if (pick ? !samePick(saved, pick) : saved && matchesPick(group.options, saved)) changes.set(group.id, pick)
    }
    if (changes.size) ports.save(changes)
  }

  const stopObservation = () => {
    observation?.controller?.abort()
    observation = null
  }

  const reconcileObservation = () => {
    const selectionsNow = usenetSelections()
    const signature = availabilitySignature()
    const enabledNow = inputs.sendRoutes.usenetReady
    const paused = Boolean(submitted().job)
    const key = [signature, enabledNow, retry, paused, sends]
    if (observation && sameValues(observation.key, key)) return
    stopObservation()
    observation = { key, controller: null }
    if (!enabledNow || !selectionsNow.length || paused) return
    const controller = new AbortController()
    observation.controller = controller
    const refresh = forceObservation
    forceObservation = false
    const work = unsent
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
        const waiting = new Set(unsent.verify)
        const lost = work.verify.filter(row => waiting.has(row))
        if (!lost.length) return
        unsent = { verify: without(unsent.verify, lost), cancel: unsent.cancel }
        ledger = recordVerification(ledger, { verify: lost })
        update()
      })
  }

  const reconcileChecks = () => {
    const { plan } = checks()
    if (plan === lastPlan.plan) return
    const key = plan.verify.length || plan.cancel.length ? JSON.stringify(plan) : ''
    const asked = lastPlan.key
    lastPlan = { plan, key }
    if (key === asked || !key) return
    unsent = plan
    sends++
  }

  const stopReview = () => {
    preflightRun?.stop()
    preflightRun = null
  }

  const reconcilePreflight = () => {
    const { busy, job } = submitted()
    const hold = checks().count > 0
    const signature = preflightSignature()
    const key = [signature, retry, busy, job ? (job.finished ? 'finished' : 'running') : null, hold]
    if (preflightRun && sameValues(preflightRun.key, key)) return
    stopReview()
    preflightRun = { key, stop: () => {} }
    if (busy || job?.finished) return
    preflight = null
    failure = null
    wholeSource = false
    diskSpace = false
    if (hold || !selections().length) return
    const controller = new AbortController()
    const cancelTimer = ports.delay(
      () => {
        const refresh = forcePreflight
        forcePreflight = false
        immediate = false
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
      },
      immediate ? 0 : PREFLIGHT_DEBOUNCE_MS,
    )
    preflightRun.stop = () => {
      controller.abort()
      cancelTimer()
    }
  }

  const reconcile = () => {
    if (!open) {
      stopObservation()
      stopReview()
      forceObservation = false
      forcePreflight = false
      return
    }
    if (!locked()) adoptPicks(groupsOf(candidates()))
    reconcileChecks()
    reconcileObservation()
    reconcilePreflight()
  }

  let updating = false
  let again = false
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
    if (!open && snapshot === CLOSED) return
    snapshot = null
    for (const listener of [...listeners]) listener()
  }

  const stopRevision = ports.usenet.subscribe(() => {
    revision = ports.usenet.revision()
    update()
  })
  const stopSubmission = ports.submission.subscribe(update)

  const sync = (next: Extract<BulkReviewCommand, { type: 'sync' }>) => {
    const wasOpen = open
    const scopeChanged = Boolean(next.listed) !== Boolean(inputs.listed)
    if (next.sendRoutes.mode !== inputs.sendRoutes.mode) adopted = null
    const { type: _sync, open: nextOpen, ...nextInputs } = next
    inputs = nextInputs
    open = nextOpen
    // Protocol picks belong to the mode that lets the person choose; another mode decides every row's protocol.
    if (inputs.sendRoutes.mode !== 'choose') protocols = NO_PROTOCOLS
    if (wasOpen && !open) {
      ports.usenet.cancelChecks(openChecks(ledger, rows(), unsent))
      unsent = EMPTY_PLAN
      ledger = EMPTY_LEDGER
      lastPlan = { plan: null, key: '' }
    }
    const stale = pickedFor !== inputs.results || scopeChanged
    if (open && (!wasOpen || stale)) immediate = true
    if (open && stale) {
      if (!locked()) {
        resetRows()
        if (!pickedFor || scopeChanged) {
          expanded = {}
          const { ready, blocked } = candidates()
          view = ready.length || !blocked.length ? 'ready' : 'unavailable'
        }
      }
      pickedFor = inputs.results
    }
    if (!open && (locked() || stale)) pickedFor = null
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
    if (command.type === 'forget') return ports.save(new Map(command.rows.map(id => [id, null])))
    immediate = command.type === 'refresh'
    switch (command.type) {
      case 'include':
        enabled = { ...enabled, [command.row]: command.included }
        break
      case 'include-rows':
        enabled = { ...enabled, ...Object.fromEntries(command.rows.map(id => [id, command.included])) }
        break
      case 'choose': {
        selected = { ...selected, [command.row]: command.option }
        enabled = { ...enabled, [command.row]: true }
        const { [command.row]: _dropped, ...kept } = protocols
        protocols = kept
        const { [command.row]: _cuts, ...otherCuts } = cuts
        cuts = otherCuts
        break
      }
      case 'cuts':
        cuts = { ...cuts, [command.row]: command.files }
        break
      case 'pick':
        if (inputs.sendRoutes.mode !== 'choose') return
        protocols = { ...protocols, [command.row]: command.protocol }
        break
      case 'pick-all': {
        if (inputs.sendRoutes.mode !== 'choose') return
        const test = eligible()
        protocols = Object.fromEntries(
          sorted().ready.map(group => [
            group.id,
            command.protocol === 'usenet' && test(group.result, picked(group)) ? 'usenet' : 'torrent',
          ]),
        )
        break
      }
      case 'refresh':
        forceObservation = true
        unsent = EMPTY_PLAN
        ledger = EMPTY_LEDGER
        lastPlan = { plan: null, key: '' }
        forcePreflight = true
        preflight = null
        failure = null
        wholeSource = false
        diskSpace = false
        retry++
        break
    }
    if (command.type !== 'refresh') savePicks()
    update()
  }

  const build = (): BulkReviewView => {
    const routes = inputs.sendRoutes
    const { job, busy } = submitted()
    const isLocked = locked()
    const finished = Boolean(job?.finished)
    const current = sorted()
    const test = eligible()
    const shown = availability()
    const known = shown?.rows ?? NO_ROWS
    const usenetShown = routes.usenetReady
    const pre = currentPreflight()
    const error = currentError()
    const chosen = selections()
    const unavailable = new Set(unavailableChoices(test).map(group => group.id))
    const checkCount = checks().count
    const usenetChecking =
      usenetShown &&
      usenetSelections().length > 0 &&
      (!shown || shown.loading || Object.values(shown.rows).some(row => row.refreshing))
    const asked = Object.keys(ledger.requested).length > 0
    const usage = checkCount > 0 || asked ? usageText(shown?.usage) : null
    const serverBlocked = pre?.blocked || []
    const blockReasons = new Map(serverBlocked.map(row => [rowKey(row), row.reason]))
    const outcomes = outcomesOf(job)
    const proofs = proofsOf(pre)
    const loading = Boolean(shown?.loading)

    const usenetLine = (group: ReviewGroup, option: PlanOption, planned = false): UsenetLine => {
      const ref = optionRef(group.result, option)
      return { row: known[rowId(ref)], loading, ...(planned ? { planned: proofs.get(rowKey(ref)) } : {}) }
    }

    const outcomeFor = (group: ReviewGroup) => {
      const index = selected[group.id] ?? group.options[0].index
      const row = outcomes?.get(rowKey({ key: group.result.key, release: index }))
      const status = !outcomes || !included(group) || selected[group.id] === undefined ? null : outcomeOf(row)
      return { status, protocols: row?.protocols || [] }
    }

    const methodFor = (group: ReviewGroup, option: PlanOption): MethodView | null => {
      if (routes.mode !== 'choose') return null
      const protocol = protocolOf(routes, known, protocols, group, option)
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
                  : awaitsCheck(known[rowId(optionRef(group.result, option))])
                    ? 'Search and check Usenet for this release, and send it to SABnzbd when a copy is found'
                    : 'Send to SABnzbd (whole Usenet source)',
              }
            : null,
      }
    }

    const sentRelease = (group: ReviewGroup, option: PlanOption): Release =>
      option.index === (selected[group.id] ?? option.index) &&
      protocolOf(routes, known, protocols, group, option) === 'torrent'
        ? withCuts(option.release, cuts[group.id])
        : option.release

    const rowInputs = [current, selected, enabled, protocols, cuts, expanded, pre, isLocked, loading, known, routes]
    const reuseRows = sameValues(rowInputs, previousRowInputs)
    previousRowInputs = rowInputs
    const cutsFor = (group: ReviewGroup, option: PlanOption) =>
      cutsView(option.release, cuts[group.id] ?? [], protocolOf(routes, known, protocols, group, option))
    const readyRow = (group: ReviewGroup, index: number): ReadyRow => {
      const outcome = outcomeFor(group)
      const previous = shownBefore.ready[index]
      if (
        reuseRows &&
        previous?.id === group.id &&
        previous.outcome.status === outcome.status &&
        sameValues(previous.outcome.protocols, outcome.protocols)
      )
        return previous
      const part = seasonPart(group.result, group.part)
      const scope = group.options[0].release.episode_selection
      const localSize = scope ? scope.local_size : part?.localSize
      const local = localSize === undefined ? 'Unknown' : formatBytes(localSize) || null
      const option = picked(group)
      const reason = blockReasons.get(rowKey({ key: group.result.key, release: option.index }))
      const notes: string[] = []
      if (!outcome.status) {
        if (reason !== undefined && reason !== checkBlockedReason(known[rowId(optionRef(group.result, option))]))
          notes.push(reason)
        if (unavailable.has(group.id)) notes.push(UNAVAILABLE_USENET)
      }
      const base = {
        id: group.id,
        notes,
        skipped: reason !== undefined,
        titleKey: cardKey(group.result),
        image: group.result.image,
        current: part?.partialHolders.join(', ') || 'Unknown',
        needsAttention: unavailable.has(group.id) || (included(group) && selected[group.id] === undefined),
        title: group.result.title,
        season: seasonLabel(group.result),
        part: group.label,
        included: included(group),
        outcome,
      }
      if (group.options.length > 1) {
        const chosenOption = group.options.find(({ index }) => index === selected[group.id]) || null
        return {
          ...base,
          cuts: chosenOption && cutsFor(group, chosenOption),
          release: chosenOption?.release ?? null,
          sizes: chosenOption
            ? {
                local,
                size: formatBytes(sentRelease(group, chosenOption).size) || 'Unknown',
                delta: null,
              }
            : null,
          method: chosenOption ? methodFor(group, chosenOption) : null,
          usenet: usenetShown && chosenOption ? usenetLine(group, chosenOption, true) : null,
          choice: {
            count: group.options.length,
            chosen: chosenOption !== null,
            pending: included(group) && chosenOption === null,
            expanded: expanded[group.id] === true,
            options: group.options.map(option => ({
              index: option.index,
              release: option.release,
              checked: selected[group.id] === option.index,
              size: formatBytes(sentRelease(group, option).size) || 'Unknown size',
              usenet: usenetShown ? usenetLine(group, option) : null,
            })),
            note:
              part?.notes ||
              (!group.part && group.result.notes && group.result.notes !== '-' ? group.result.notes : undefined) ||
              'No release note provided.',
          },
        }
      }
      const { release } = option
      const { size } = sentRelease(group, option)
      const delta = size && localSize ? size - localSize : 0
      const usenet = usenetShown ? usenetLine(group, option, true) : null
      return {
        ...base,
        release,
        cuts: cutsFor(group, option),
        sizes: {
          local,
          size: formatBytes(size) || 'Unknown',
          delta: delta ? `${delta > 0 ? '+' : '−'}${formatBytes(Math.abs(delta))}` : null,
        },
        method: methodFor(group, option),
        usenet,
        choice: null,
      }
    }

    const blockedRow = (group: ReviewGroup): BlockedRow => {
      const groups = group.options.map(({ release }) => release.releaseGroup).join(' · ')
      return {
        titleKey: cardKey(group.result),
        id: group.id,
        title: group.result.title,
        season: seasonLabel(group.result),
        part: group.label,
        exclusion:
          (protocols[group.id] === 'usenet' && selected[group.id] !== undefined) || included(group)
            ? { included: included(group), usenet: protocols[group.id] === 'usenet' }
            : null,
        sources: {
          label: blockedLabel(
            group.options.map(option =>
              routes.release(group.result, option.release, known[rowId(optionRef(group.result, option))]),
            ),
            groups,
          ),
          title: groups,
        },
        usenet: usenetShown ? group.options.map(option => usenetLine(group, option)) : [],
      }
    }

    const skippedRows = (): SkippedRow[] => {
      const byKey = resultsOf(inputs.results)
      const ruledOut = new Set(
        current.blocked.flatMap(({ result, options }) =>
          options.map(({ index }) => rowKey({ key: result.key, release: index })),
        ),
      )
      return serverBlocked.flatMap(row => {
        const id = rowKey(row)
        const item = byKey.get(row.key)
        if (!item || ruledOut.has(id)) return []
        const season = [seasonLabel(item), item.releases[row.release]?.part].filter(Boolean).join(' · ')
        return [{ titleKey: cardKey(item), id, title: item.title, season, reason: row.reason }]
      })
    }
    const skipped = reuseRows ? shownBefore.skipped : keepUnchanged(shownBefore.skipped, skippedRows())
    const growth = chosen.reduce<number | null>((sum, selection) => {
      if (sum === null || blockReasons.has(rowKey(selection))) return sum
      const result = resultsOf(inputs.results).get(selection.key)!
      const release = result.releases[selection.release]
      const local = release.episode_selection
        ? release.episode_selection.local_size
        : seasonPart(result, release.part)?.localSize
      return local === undefined || !release.size ? null : sum + withCuts(release, selection.cuts).size - local
    }, 0)
    const pendingChoices = current.ready.filter(
      group => group.options.length > 1 && included(group) && selected[group.id] === undefined,
    ).length
    const units = (pre?.new_torrents || 0) + (pre?.new_nzbs || 0)
    const checking = !pre && !error && !job && chosen.length > 0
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
      outdated: isLocked ? [] : outdatedOf(inputs.picks, inputs.library),
      locked: isLocked,
      stage: job && !job.finished ? 'sending' : finished ? 'finished' : 'review',
      progress: job && !job.finished ? jobProgress(job) : null,
      view,
      counts: {
        eligible: current.ready.length,
        unavailable: current.blocked.length + skipped.length || null,
      },
      methodChoice: routes.mode === 'choose',
      presets: {
        torrent: !isLocked && current.ready.length > 0,
        usenet: !isLocked && current.ready.some(group => group.options.some(option => test(group.result, option))),
      },
      notices: {
        refreshing: usenetChecking && checkCount === 0,
        checks: checkCount > 0 ? verifyProgressText(checkCount) : null,
        usage,
        error: shown?.error ?? null,
      },
      refresh: !finished,
      emptyText: usenetChecking
        ? 'Checking whether these upgrades are available on Usenet…'
        : inputs.listed
          ? 'None of your picks can be downloaded right now. Show other results to add upgrades.'
          : 'No upgrades here. Show the entire library to see every upgrade.',
      ready: keepUnchanged(shownBefore.ready, current.shown.ready.map(readyRow)),
      blocked: reuseRows
        ? shownBefore.blocked
        : keepUnchanged(shownBefore.blocked, current.shown.blocked.map(blockedRow)),
      skipped,
      plan: {
        selectionCount: chosen.length,
        growth,
        preflight: pre,
        error,
        checking,
        finished,
        wholeSource,
        diskSpace,
      },
      footer: job ? null : { pendingChoices, unavailableChoices: unavailable.size, skipped: serverBlocked.length },
      start: {
        disabled: startDisabled,
        title: unavailable.size
          ? 'Choose another method or exclude unavailable Usenet choices'
          : !chosen.length
            ? 'Select at least one upgrade first'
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
              rows: current.ready
                .filter(
                  group =>
                    included(group) &&
                    selected[group.id] !== undefined &&
                    !blockReasons.has(rowKey({ key: group.result.key, release: selected[group.id] })),
                )
                .map(group => group.id),
              acknowledge: { whole_source: wholeSource || undefined, disk_space: diskSpace || undefined },
            }
          : null,
    }
  }

  const renew = async (): Promise<string | null> => {
    const before = currentPreflight()
    if (!before) return null
    const after = await ports.preflight(selections(), false, new AbortController().signal)
    const accepted = (!after.requires_whole_ack || wholeSource) && (!after.requires_space_ack || diskSpace)
    return accepted && samePlan(before, after) && !spaceRanOut(before, after) ? after.plan_id : null
  }

  return {
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => {
      if (!snapshot) {
        if (!open) previousRowInputs = []
        snapshot = open ? build() : CLOSED
        shownBefore = snapshot
      }
      return snapshot
    },
    dispatch,
    renew,
    dispose: () => {
      if (disposed) return
      if (open) ports.usenet.cancelChecks(openChecks(ledger, rows(), unsent))
      disposed = true
      stopRevision()
      stopSubmission()
      stopObservation()
      stopReview()
      listeners.clear()
    },
  }
}
