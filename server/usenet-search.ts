// Finds a Usenet copy of a release the hash indexers do not carry. Searching costs no grab. Verifying fetches an NZB,
// which counts as a grab on the indexer, so it runs only for a user action, within a daily limit. The Prowlarr key and
// download references never reach a log line, an error message or an availability row.

import { formatDateTime } from '../shared/datetime-format.js'
import { isInfoHash } from '../shared/ids.js'
import { VIDEO_FILE } from '../shared/releases.js'
import type { ProwlarrIndexerUsage, UsenetFailureCode, UsenetHashAvailability } from '../shared/usenet-contracts.js'
import { credentialsProblem } from './config.js'
import { log } from './logging.js'
import {
  ProwlarrError,
  downloadPathFromRef,
  downloadRef,
  knownProwlarrIndexers,
  privateSearchSettings,
  prowlarrGrabNzb,
  prowlarrFingerprint,
  prowlarrIndexers,
  prowlarrSettings,
  searchIndexer,
  type ProwlarrFailureScope,
  type ProwlarrIndexer,
  type ProwlarrSearchResult,
  type ProwlarrSettings,
} from './prowlarr.js'
import { gradeNzb, NZB_GRADER_VERSION, nzbFiles, type NzbGrade, type SourceFile } from './source-files.js'
import type { NzbFile } from './newznab-xml.js'
import type { Config, PrivateSource } from './types.js'
import { safeText } from './indexer-http.js'
import { FlightTable, LookupEpoch, LookupGuardTimeout, WarningThrottle, type Running } from './lookup-flights.js'
import { LookupScheduler, ProviderPausedError, type ChannelPause, type LookupPacing } from './usenet-scheduler.js'
import { usenetParts } from './usenet-runtime.js'
import {
  RETRY_MIN_MS,
  failedAvailability,
  lastCheckedAt,
  matchAvailability,
  notConfigured,
  recordAvailability,
  recordOutcomes,
  retryDue,
  searchRecordState,
  standing,
  type IndexerOutcome,
  type Standing,
} from './usenet-search-state.js'
import {
  UsenetSearchStore,
  type PeekedCandidate,
  type PeekedRecord,
  type StoredCandidate,
  type StoredCheck,
  nzbSha256,
} from './usenet-search-store.js'
import {
  CANDIDATE_LIMIT,
  candidateEntryId,
  isPlausible,
  isStrong,
  queryLadder,
  rankCandidates,
  sourceFacts,
  type SearchQuery,
  type SearchTerms,
  type SourceFacts,
} from './usenet-search-terms.js'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const UNREADABLE_RETRY_MS = 7 * DAY
const SEARCH_GUARD_MS = 50_000
const FETCH_GUARD_MS = 130_000
const NAME_LIMIT = 60
const TITLE_LIMIT = 500

const NOT_SET_UP = 'Prowlarr is not set up.'
const NO_USENET_INDEXER = 'Prowlarr has no Usenet indexer.'
const NZB_UNKNOWN = 'The NZB found through Prowlarr is no longer known. Re-run the review before submitting.'
const NZB_CHANGED = 'The NZB changed since it was checked. Re-run the review before submitting.'
/** Two of the six slots are kept for foreground work, so a sweep never holds up a search or a review. */
export const SEARCH_PACING = {
  concurrency: 6,
  foregroundReserved: 2,
  foregroundMinIntervalMs: 200,
  backgroundMinIntervalMs: 2_000,
} satisfies Partial<LookupPacing>

export class SearchParts {
  readonly scheduler: LookupScheduler
  readonly store: UsenetSearchStore
  readonly now: () => number
  readonly fetch: typeof fetch
  readonly epoch = new LookupEpoch()
  readonly searches = new FlightTable<SearchResult, SearchExtras>(this.epoch)
  readonly verifies = new FlightTable<VerifyResult, VerifyExtras>(this.epoch)
  readonly resolving = new Map<string, Set<ResolveCall>>()
  readonly failures = new Map<string, LookupFailure>()
  readonly indexerFailures = new Map<string, { code: UsenetFailureCode; message: string }>()
  readonly sourceFiles = new Map<string, SourceFile[]>()
  readonly warnings = new WarningThrottle({ now: () => this.now() })
  readonly disabledUntil = new Map<string, number>()
  known: { fingerprint: string; indexers: ProwlarrIndexer[] } | undefined

  constructor(options: {
    now: () => number
    fetch: typeof fetch
    searchFile?: string
    nzbDir?: string
    pacing?: Partial<LookupPacing>
  }) {
    this.now = options.now
    this.fetch = options.fetch
    this.scheduler = new LookupScheduler({ ...SEARCH_PACING, ...options.pacing }, this.now)
    this.store = new UsenetSearchStore(options.searchFile, options.nzbDir, { now: this.now })
  }

  invalidate(config: Config): void {
    this.cancelWork()
    if (credentialsProblem() || config.lost_credentials.includes('prowlarr_key')) return
    const removed = this.store.retainFingerprint(connectionFingerprint(config))
    if (removed) log('INFO', `Usenet search store dropped ${removed} record(s) of another Prowlarr connection`)
  }

  flush(): boolean {
    return this.store.flush()
  }

  retain(keep: ReadonlySet<string>): number {
    for (const sourceId of this.sourceFiles.keys()) if (!keep.has(sourceId)) this.sourceFiles.delete(sourceId)
    return this.store.retainSources(keep)
  }

  discard(): void {
    this.cancelWork()
    this.store.reset()
  }

  private cancelWork(): void {
    const queued = this.verifies.flights().map(check => check.queued)
    this.epoch.invalidate()
    this.failures.clear()
    this.indexerFailures.clear()
    this.warnings.clear()
    this.disabledUntil.clear()
    this.known = undefined
    for (const wait of queued) wait?.abort()
    // Channels are named by indexer ID, and another Prowlarr numbers other indexers the same way.
    this.scheduler.reset()
  }
}

const parts = (): SearchParts => usenetParts().search

export type UsenetSearchContext = SearchTerms

export interface UsenetSearchSnapshot {
  availability: UsenetHashAvailability
  checkedAt: number
  stale: boolean
  running: boolean
}

export interface UsenetSourceOutcome extends UsenetSearchSnapshot {
  queries: { indexer: string; count: number }[]
  deferred: boolean
  deferredIndexers?: number[]
  deferredUntil?: number
  fetched: number
  reason?: string
  cancelled?: boolean
}

interface LookupFailure {
  code: UsenetFailureCode
  message: string
  failedAt: number
  retryAt: number
}

interface SearchResult {
  complete: boolean
  deferred: boolean
  deferredIndexers?: number[]
  deferredUntil?: number
  queries: { indexer: string; count: number }[]
  cancelled?: true
  unconfigured?: string
}

interface VerifyResult {
  fetched: number
  reason?: string
  cancelled?: true
  unconfigured?: string
}

interface SearchExtras {
  loose: boolean
}
type SearchFlight = Running<SearchResult, SearchExtras>

interface VerifyExtras {
  limit: number
  loose: boolean
  queued?: AbortController
  withdrawn?: true
}
type VerifyFlight = Running<VerifyResult, VerifyExtras>

interface ResolveCall {
  cancellable: boolean
  withdrawn: boolean
}

interface SearchRequest {
  config: Config
  settings: ProwlarrSettings
  fingerprint: string
  source: PrivateSource
  terms: UsenetSearchContext
  refresh: boolean
  alsoAsk: readonly number[]
}

interface IndexerRun {
  indexer: ProwlarrIndexer
  name: string
  channel: string
  active: boolean
  answered: boolean
  deferred: boolean
  retryAt: number
  queries: number
}

const NOTHING: SearchResult = { complete: false, deferred: false, queries: [] }
const SEARCH_CANCELLED: SearchResult = { complete: true, deferred: false, queries: [], cancelled: true }
const VERIFY_CANCELLED: VerifyResult = { fetched: 0, cancelled: true }
const ANSWERED = { kind: 'answered' }
const REFUSED: unique symbol = Symbol('refused')

const sourceKey = (fingerprint: string, sourceId: string) => `${fingerprint}\u0000${sourceId}`
const indexerKey = (fingerprint: string, indexerId: number) => `${fingerprint}\u0000${indexerId}`
const channelOf = (indexerId: number) => `prowlarr:${indexerId}`
const indexerName = (indexer: { id: number; name: string }) =>
  safeText(indexer.name, NAME_LIMIT) || `Indexer ${indexer.id}`
const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000))

function connectionFor(config: Config, sourceId: string): ProwlarrSettings | null {
  return isInfoHash(sourceId) ? prowlarrSettings(config) : privateSearchSettings(config)
}

function connectionFingerprint(config: Config): string | null {
  return config.prowlarr_url && config.prowlarr_key
    ? prowlarrFingerprint({ baseUrl: config.prowlarr_url, apiKey: config.prowlarr_key })
    : null
}

function requestFailure(error: unknown, operation: string, scope: ProwlarrFailureScope = 'indexer'): ProwlarrError {
  if (error instanceof ProwlarrError) return error
  if (error instanceof LookupGuardTimeout)
    return new ProwlarrError('timeout', `The ${operation} did not finish in time`, undefined, scope)
  return new ProwlarrError('network', `The ${operation} failed`, undefined, scope)
}

const failedOutcome = (failure: ProwlarrError) => ({
  kind: 'failed',
  code: failure.code,
  ...(failure.retryAfterMs ? { retry_after_ms: failure.retryAfterMs } : {}),
})

function retryTime(channel: string, failure: ProwlarrError, now: number): number {
  const asked = Math.max(now + RETRY_MIN_MS, now + (failure.retryAfterMs ?? 0), parts().scheduler.pausedUntil(channel))
  return Math.ceil(asked)
}

function rememberFailure(key: string, failure: ProwlarrError): void {
  const now = parts().now()
  parts().failures.set(key, {
    code: failure.code,
    message: failure.message,
    failedAt: now,
    retryAt: now + Math.max(RETRY_MIN_MS, failure.retryAfterMs ?? 0),
  })
  parts().warnings.warn('prowlarr', `Prowlarr NZB lookup failed: ${failure.message}`)
}

function rememberedFailure(key: string, now = parts().now()): LookupFailure | undefined {
  const failure = parts().failures.get(key)
  return failure && !retryDue(failure.failedAt, failure.retryAt, now) ? failure : undefined
}

function noteIndexers(fingerprint: string, indexers: ProwlarrIndexer[]): void {
  parts().known = { fingerprint, indexers }
  const now = parts().now()
  for (const indexer of indexers) {
    const channel = channelOf(indexer.id)
    parts().scheduler.describe(channel, { label: indexerName(indexer) })
    const until = indexer.disabledTill ?? 0
    if (until > now) {
      parts().scheduler.pause(channel, until, 'server')
      parts().disabledUntil.set(channel, until)
    } else if (parts().disabledUntil.has(channel)) {
      if (parts().scheduler.pausedUntil(channel) === parts().disabledUntil.get(channel))
        parts().scheduler.resume(channel)
      parts().disabledUntil.delete(channel)
    }
  }
}

export async function usenetIndexers(settings: ProwlarrSettings): Promise<ProwlarrIndexer[]> {
  const current = parts().epoch.stamp()
  const indexers = (await prowlarrIndexers(settings)).filter(indexer => indexer.protocol === 'usenet')
  if (current()) noteIndexers(prowlarrFingerprint(settings), indexers)
  return indexers
}

export function knownUsenetIndexers(settings: ProwlarrSettings): ProwlarrIndexer[] | undefined {
  const indexers = knownProwlarrIndexers(settings)?.filter(indexer => indexer.protocol === 'usenet')
  if (indexers) noteIndexers(prowlarrFingerprint(settings), indexers)
  return indexers
}

/** Background searches an indexer may get in 24 hours; 0 is no limit. Half of Prowlarr's own limit is left to others. */
function searchLimit(config: Config, indexer: ProwlarrIndexer): number {
  const own = indexer.queryLimitPerDay ? Math.max(1, Math.floor(indexer.queryLimitPerDay / 2)) : 0
  const configured = Math.max(0, config.prowlarr_search_limit)
  return own && configured ? Math.min(own, configured) : own || configured
}

function fetchBlock(
  config: Config,
  fingerprint: string,
  indexerId: number,
  name: string,
  now: number,
): string | undefined {
  const channel = channelOf(indexerId)
  if (parts().scheduler.isPaused(channel, now))
    return parts().scheduler.pausedFailure(channel, parts().scheduler.pausedUntil(channel)).message
  const limit = config.prowlarr_fetch_limit
  if (!(limit > 0) || parts().store.usage(fingerprint, indexerId, now).fetches < limit) return undefined
  const next = new Date(parts().store.nextAvailableAt(fingerprint, indexerId, 'fetch', limit, now))
  return `Daily NZB check limit reached for ${name}. Next check at ${formatDateTime(next, config.datetime_format)}.`
}

function verifyBlock(config: Config, fingerprint: string, record: PeekedRecord, now: number): string | undefined {
  let reason: string | undefined
  for (const candidate of record.candidates) {
    if (standing(candidate, now) !== 'unchecked') continue
    const block = fetchBlock(config, fingerprint, candidate.indexer_id, candidate.indexer, now)
    if (!block) return undefined
    reason ??= block
  }
  return reason
}

function knownIndexers(fingerprint: string): ProwlarrIndexer[] | undefined {
  const known = parts().known
  return known?.fingerprint === fingerprint ? known.indexers : undefined
}

function snapshotOf(config: Config, fingerprint: string, sourceId: string, now: number): UsenetSearchSnapshot {
  const key = sourceKey(fingerprint, sourceId)
  const record = parts().store.peek(fingerprint, sourceId)
  const derived = searchRecordState(record, now, knownIndexers(fingerprint))
  const failure = rememberedFailure(key, now)
  const running = parts().resolving.has(key) || parts().searches.has(key) || parts().verifies.has(key)
  if (!record || derived.state === 'not_checked') {
    if (failure)
      return {
        availability: failedAvailability(sourceId, failure.code, failure.message),
        checkedAt: 0,
        stale: false,
        running,
      }
    const availability: UsenetHashAvailability = { hash: sourceId, provider: 'prowlarr', state: 'not_checked' }
    return { availability, checkedAt: 0, stale: true, running }
  }
  const waiting = derived.state === 'unverified' ? verifyBlock(config, fingerprint, record, now) : undefined
  const silent = derived.failed && parts().indexerFailures.get(indexerKey(fingerprint, derived.failed.indexer_id))
  const availability = recordAvailability(record, derived, now, {
    ...(waiting ? { waiting } : {}),
    ...(silent ? { silent } : {}),
  })
  if (failure) availability.refresh_error = failure.message
  return {
    availability,
    checkedAt: derived.state === 'lookup_failed' ? 0 : lastCheckedAt(record),
    stale: derived.stale,
    running,
  }
}

function outcomeOf(
  config: Config,
  fingerprint: string,
  sourceId: string,
  result: Partial<SearchResult & VerifyResult>,
): UsenetSourceOutcome {
  const done = {
    queries: [...(result.queries ?? [])],
    deferred: result.deferred ?? false,
    ...(result.deferredIndexers ? { deferredIndexers: result.deferredIndexers } : {}),
    ...(result.deferredUntil ? { deferredUntil: result.deferredUntil } : {}),
    fetched: result.fetched ?? 0,
    ...(result.reason ? { reason: result.reason } : {}),
  }
  if (result.cancelled)
    return {
      availability: failedAvailability(sourceId, 'network', 'lookup cancelled'),
      checkedAt: 0,
      stale: true,
      running: false,
      ...done,
      cancelled: true,
    }
  if (result.unconfigured)
    return {
      availability: notConfigured(sourceId, result.unconfigured),
      checkedAt: 0,
      stale: false,
      running: false,
      ...done,
    }
  const key = sourceKey(fingerprint, sourceId)
  return {
    ...snapshotOf(config, fingerprint, sourceId, parts().now()),
    running: parts().searches.has(key) || parts().verifies.has(key),
    ...done,
  }
}

function candidateOf(result: ProwlarrSearchResult, indexer: string): StoredCandidate | undefined {
  const ref = downloadRef(result)
  if (!ref) return undefined
  return {
    entry_id: candidateEntryId(result.indexer_id, result.guid),
    indexer_id: result.indexer_id,
    indexer,
    title: safeText(result.title, TITLE_LIMIT),
    size: result.size,
    ...(result.files !== undefined ? { files: result.files } : {}),
    ...(result.grabs !== undefined ? { grabs: result.grabs } : {}),
    ...(result.posted_at !== undefined ? { posted_at: result.posted_at } : {}),
    ...(result.info_url ? { info_url: result.info_url } : {}),
    download: { link: ref.link, file: ref.file },
  }
}

function storeSearch(
  fingerprint: string,
  sourceId: string,
  facts: SourceFacts,
  indexers: ProwlarrIndexer[],
  runs: IndexerRun[],
  found: Map<string, StoredCandidate>,
): void {
  const at = parts().now()
  const current = parts().store.get(fingerprint, sourceId)
  const enabled = new Set(indexers.map(indexer => indexer.id))
  const merged = new Map<string, StoredCandidate>()
  const checkable = new Set<Standing>(['unchecked', 'blocked'])
  for (const candidate of current?.candidates ?? [])
    if (enabled.has(candidate.indexer_id) || !checkable.has(standing(candidate, at)))
      merged.set(candidate.entry_id, candidate)
  for (const [entry, candidate] of found) {
    const old = merged.get(entry)
    merged.set(entry, {
      ...candidate,
      ...(old?.check ? { check: old.check } : {}),
      ...(old?.rejected ? { rejected: old.rejected } : {}),
    })
  }
  const everything = [...merged.values()]
  const ranked = rankCandidates(
    everything.filter(candidate => !candidate.rejected),
    facts,
  )
  const kept = [...ranked, ...everything.filter(candidate => candidate.rejected)]
  let room = CANDIDATE_LIMIT
  const candidates = kept.filter(candidate => Boolean(candidate.check || candidate.rejected) || room-- > 0)

  const ran = new Map(runs.map(run => [run.indexer.id, run]))
  const outcomes = indexers.map((indexer): IndexerOutcome => {
    const run = ran.get(indexer.id)
    return {
      id: indexer.id,
      name: indexerName(indexer),
      outcome: !run ? 'not_asked' : run.deferred ? 'skipped' : run.answered ? 'answered' : 'failed',
      retry_at: run?.retryAt ?? 0,
    }
  })
  parts().store.put({
    source_id: sourceId,
    fingerprint,
    ...recordOutcomes(current, outcomes, at, { found: candidates.length > 0 }),
    candidates,
  })
}

async function runSearch(flight: SearchFlight, request: SearchRequest): Promise<SearchResult> {
  const { config, settings, fingerprint, source, terms, refresh, alsoAsk } = request
  const key = sourceKey(fingerprint, source.id)
  const { signal } = flight
  const cancelled = () => !flight.current
  let indexers: ProwlarrIndexer[]
  try {
    indexers = await usenetIndexers(settings)
  } catch (error) {
    if (cancelled()) return SEARCH_CANCELLED
    rememberFailure(key, requestFailure(error, 'search', 'prowlarr'))
    return { ...NOTHING, complete: true }
  }
  if (cancelled()) return SEARCH_CANCELLED
  if (!indexers.length) return { ...NOTHING, complete: true, unconfigured: NO_USENET_INDEXER }

  const startedAt = parts().now()
  const before = parts().store.peek(fingerprint, source.id)
  const due =
    refresh || !before
      ? indexers.map(indexer => indexer.id)
      : [...searchRecordState(before, startedAt, indexers).ask, ...alsoAsk]
  const runs = indexers
    .filter(indexer => due.includes(indexer.id))
    .map((indexer): IndexerRun => ({
      indexer,
      name: indexerName(indexer),
      channel: channelOf(indexer.id),
      active: true,
      answered: true,
      deferred: false,
      retryAt: 0,
      queries: 0,
    }))
  if (!runs.length) return NOTHING

  const facts = sourceFacts(source.files, terms.releaseGroup)
  const found = new Map<string, StoredCandidate>()
  const stored = new Map(before?.candidates.map(candidate => [candidate.entry_id, candidate]))
  let fatal: ProwlarrError | undefined
  let deferredUntil = 0

  const fail = (run: IndexerRun, retryAt: number, code: UsenetFailureCode, message: string) => {
    run.active = false
    run.answered = false
    run.retryAt = Math.max(run.retryAt, retryAt)
    parts().indexerFailures.set(indexerKey(fingerprint, run.indexer.id), { code, message })
  }
  const refused = (run: IndexerRun): boolean => {
    const limit = searchLimit(config, run.indexer)
    if (!limit || parts().store.usage(fingerprint, run.indexer.id).searches < limit) return false
    run.active = false
    run.answered = false
    run.deferred = true
    const next = parts().store.nextAvailableAt(fingerprint, run.indexer.id, 'search', limit)
    deferredUntil = deferredUntil ? Math.min(deferredUntil, next) : next
    return true
  }
  const ask = async (run: IndexerRun, query: SearchQuery): Promise<void> => {
    if (flight.background && refused(run)) return
    const job = parts().scheduler.schedule({
      channel: run.channel,
      background: flight.background,
      signal,
      guardMs: SEARCH_GUARD_MS,
      work: async (): Promise<ProwlarrSearchResult[] | typeof REFUSED> => {
        if (flight.background) {
          if (refused(run)) return REFUSED
          parts().store.countSearch(fingerprint, run.indexer.id)
        }
        run.queries++
        return searchIndexer({ ...settings, signal }, run.indexer, query, parts().fetch)
      },
      outcome: settled => {
        if (settled.ok) return settled.value === REFUSED ? undefined : ANSWERED
        const failure = requestFailure(settled.error, 'search')
        return failure.scope === 'prowlarr' ? undefined : failedOutcome(failure)
      },
    })
    let results: ProwlarrSearchResult[] | typeof REFUSED
    try {
      results = await flight.wait(job)
    } catch (error) {
      if (error instanceof ProviderPausedError) {
        const rateLimited = parts().scheduler.pausedFailure(run.channel, error.until).code === 'rate_limited'
        fail(
          run,
          error.until,
          rateLimited ? 'rate_limited' : 'server',
          rateLimited
            ? `${run.name} is rate limiting requests and is not asked for now.`
            : `Requests to ${run.name} are failing; it is not asked for now.`,
        )
        return
      }
      if (cancelled()) return
      const failure = requestFailure(error, 'search')
      if (failure.scope === 'prowlarr') fatal ??= failure
      else {
        fail(run, retryTime(run.channel, failure, parts().now()), failure.code, failure.message)
        parts().warnings.warn(run.channel, `Prowlarr search of ${run.name} failed: ${failure.message}`)
      }
      return
    }
    if (results === REFUSED) return
    for (const result of results) {
      const candidate = candidateOf(result, run.name)
      if (candidate && isPlausible(candidate, facts)) found.set(candidate.entry_id, candidate)
    }
  }
  const settled = () =>
    [...found.values()].some(candidate => {
      const old = stored.get(candidate.entry_id)
      const seen = old ? standing(old, startedAt) : 'unchecked'
      return seen !== 'graded' && seen !== 'rejected' && isStrong(candidate, facts)
    })

  for (const run of runs) {
    const until = run.indexer.disabledTill ?? 0
    if (until > startedAt) fail(run, until, 'server', `${run.name} is disabled in Prowlarr after repeated failures.`)
  }
  for (const query of queryLadder(source.files, terms)) {
    const active = runs.filter(run => run.active)
    if (!active.length) break
    await Promise.all(active.map(run => ask(run, query)))
    if (cancelled()) return SEARCH_CANCELLED
    if (fatal || settled()) break
  }

  const queries = runs.filter(run => run.queries).map(run => ({ indexer: run.name, count: run.queries }))
  if (fatal) {
    rememberFailure(key, fatal)
    return { complete: true, deferred: false, queries }
  }
  for (const run of runs) if (run.answered) parts().indexerFailures.delete(indexerKey(fingerprint, run.indexer.id))
  const deferredIndexers = runs.filter(run => run.deferred).map(run => run.indexer.id)
  const deferred = deferredIndexers.length > 0
  if (runs.some(run => !run.deferred)) storeSearch(fingerprint, source.id, facts, indexers, runs, found)
  parts().failures.delete(key)
  return {
    complete: runs.length === indexers.length && !deferred,
    deferred,
    ...(deferred ? { deferredIndexers, deferredUntil } : {}),
    queries,
  }
}

function sharedSearch(request: SearchRequest, background: boolean, loose: boolean): Promise<SearchResult> {
  const key = sourceKey(request.fingerprint, request.source.id)
  const running = parts().searches.join(key, background)
  if (running) {
    if (!loose) running.loose = false
    return request.refresh
      ? running.promise.then(result => (result.complete ? result : sharedSearch(request, background, loose)))
      : running.promise
  }
  if (!request.refresh && rememberedFailure(key)) return Promise.resolve(NOTHING)
  return parts().searches.start(key, { background, loose }, flight =>
    runSearch(flight, request).catch((error: unknown): SearchResult => {
      rememberFailure(key, requestFailure(error, 'search', 'prowlarr'))
      return { ...NOTHING, complete: true }
    }),
  ).promise
}

export async function searchSource(
  config: Config,
  source: PrivateSource,
  context: UsenetSearchContext,
  {
    background = false,
    refresh = false,
    cancellable = false,
    alsoAsk = [],
  }: { background?: boolean; refresh?: boolean; cancellable?: boolean; alsoAsk?: readonly number[] } = {},
): Promise<UsenetSourceOutcome> {
  const settings = connectionFor(config, source.id)
  if (!settings) return outcomeOf(config, '', source.id, { unconfigured: NOT_SET_UP })
  const fingerprint = prowlarrFingerprint(settings)
  noteSource(fingerprint, source)
  const request: SearchRequest = { config, settings, fingerprint, source, terms: context, refresh, alsoAsk }
  return outcomeOf(config, fingerprint, source.id, await sharedSearch(request, background, cancellable))
}

function checkOf(grade: NzbGrade, at: number, sha256: string): StoredCheck {
  return {
    at,
    proof: grade.proof,
    files_matched: grade.files_matched,
    names_matched: grade.names_matched,
    files_expected: grade.files_expected,
    sizes_known: grade.sizes_known,
    ...(grade.ratio ? { ratio: grade.ratio } : {}),
    nzb_sha256: sha256,
    grader: NZB_GRADER_VERSION,
  }
}

/** Written before anything else happens, so a fetch is never spent twice after a crash. */
function saveCheck(
  fingerprint: string,
  sourceId: string,
  entryId: string,
  check: StoredCheck | undefined,
  store = parts().store,
): void {
  const record = store.get(fingerprint, sourceId)
  const candidate = record?.candidates.find(entry => entry.entry_id === entryId)
  if (!record || !candidate) return
  if (check) candidate.check = check
  else delete candidate.check
  store.put(record, { durable: true })
}

function logGrade(indexer: string, grade: NzbGrade): void {
  const ratio = grade.ratio ? `ratio ${grade.ratio[0].toFixed(4)} to ${grade.ratio[1].toFixed(4)}` : 'no ratio measured'
  log('INFO', `Usenet NZB from ${indexer} graded ${grade.proof}; ${ratio}`)
}

const gradedBefore = (candidate: PeekedCandidate): boolean => {
  const check = candidate.check
  return Boolean(
    check?.nzb_sha256 && !check.unavailable && !candidate.rejected && (check.grader ?? 1) < NZB_GRADER_VERSION,
  )
}

function regradeKept(fingerprint: string, source: PrivateSource): void {
  if (!source.files.length) return
  if (!parts().store.peek(fingerprint, source.id)?.candidates.some(gradedBefore)) return
  const record = parts().store.get(fingerprint, source.id)!
  let changed = false
  for (const candidate of record.candidates) {
    const check = candidate.check
    if (!check?.nzb_sha256 || !gradedBefore(candidate)) continue
    const bytes = parts().store.readNzb(check.nzb_sha256)
    if (!bytes) continue
    const grade = gradeNzb(nzbFiles(bytes), source.files)
    candidate.check = checkOf(grade, check.at, check.nzb_sha256)
    changed = true
    if (grade.proof !== check.proof)
      log('INFO', `Usenet NZB from ${candidate.indexer} graded again: ${check.proof} is now ${grade.proof}`)
  }
  if (changed) parts().store.put(record, { durable: true })
}

function noteSource(fingerprint: string, source: PrivateSource): void {
  parts().sourceFiles.set(source.id, source.files)
  regradeKept(fingerprint, source)
}

export function regradeSource(config: Config, source: PrivateSource): void {
  const settings = connectionFor(config, source.id)
  if (settings) noteSource(prowlarrFingerprint(settings), source)
}

type FetchResult =
  { kind: 'fetched'; nzb: Uint8Array; files: NzbFile[] } | { kind: 'blocked'; reason: string } | { kind: 'withdrawn' }

async function fetchNzb(
  config: Config,
  settings: ProwlarrSettings,
  fingerprint: string,
  candidate: PeekedCandidate,
  indexer: string,
  signal: AbortSignal,
  queued: AbortSignal = signal,
): Promise<FetchResult | { kind: 'failed'; failure: ProwlarrError } | { kind: 'cancelled' }> {
  const channel = channelOf(candidate.indexer_id)
  let started = false
  try {
    return await parts().scheduler.schedule<FetchResult>({
      channel,
      signal,
      waitSignal: queued,
      guardMs: FETCH_GUARD_MS,
      work: async () => {
        started = true
        if (queued.aborted) return { kind: 'withdrawn' }
        // Read with the slot in hand: checks of other sources spend the same daily limit.
        const block = fetchBlock(config, fingerprint, candidate.indexer_id, indexer, parts().now())
        if (block) return { kind: 'blocked', reason: block }
        parts().store.countFetch(fingerprint, candidate.indexer_id)
        const path = downloadPathFromRef(settings, { indexer_id: candidate.indexer_id, ...candidate.download })
        const nzb = await prowlarrGrabNzb({ ...settings, signal }, { download_path: path }, parts().fetch)
        return { kind: 'fetched', nzb: nzb.bytes, files: nzb.files }
      },
      outcome: settled => {
        if (settled.ok) return settled.value.kind === 'fetched' ? ANSWERED : undefined
        const failure = requestFailure(settled.error, 'NZB download')
        return failure.scope === 'indexer' ? failedOutcome(failure) : undefined
      },
    }).result
  } catch (error) {
    if (signal.aborted) return { kind: 'cancelled' }
    if (started) return { kind: 'failed', failure: requestFailure(error, 'NZB download') }
    if (queued.aborted) return { kind: 'withdrawn' }
    const until = error instanceof ProviderPausedError ? error.until : parts().scheduler.pausedUntil(channel)
    return { kind: 'blocked', reason: parts().scheduler.pausedFailure(channel, until).message }
  }
}

async function runVerify(
  flight: VerifyFlight,
  config: Config,
  settings: ProwlarrSettings,
  fingerprint: string,
  source: PrivateSource,
): Promise<VerifyResult> {
  const key = sourceKey(fingerprint, source.id)
  const cancelled = () => !flight.current
  let indexers: ProwlarrIndexer[]
  try {
    indexers = await usenetIndexers(settings)
  } catch (error) {
    if (cancelled()) return VERIFY_CANCELLED
    rememberFailure(key, requestFailure(error, 'NZB check', 'prowlarr'))
    return { fetched: 0 }
  }
  if (cancelled()) return VERIFY_CANCELLED
  if (!indexers.length) return { fetched: 0, unconfigured: NO_USENET_INDEXER }
  const names = new Map(indexers.map(indexer => [indexer.id, indexerName(indexer)]))
  const videos = source.files.filter(file => VIDEO_FILE.test(file.name)).length
  const stopped = new Set<number>()
  const tried = new Set<string>()
  let fetched = 0
  let reason: string | undefined
  while (fetched < flight.limit && !flight.withdrawn) {
    const now = parts().now()
    const record = parts().store.peek(fingerprint, source.id)
    if (!record || searchRecordState(record, now).state === 'available') break
    const candidate = record.candidates.find(
      entry =>
        standing(entry, now) === 'unchecked' &&
        !tried.has(entry.entry_id) &&
        !stopped.has(entry.indexer_id) &&
        names.has(entry.indexer_id),
    )
    if (!candidate) break
    tried.add(candidate.entry_id)
    const indexer = names.get(candidate.indexer_id)!
    const block = fetchBlock(config, fingerprint, candidate.indexer_id, indexer, now)
    flight.queued = block ? undefined : new AbortController()
    const step = flight.queued
      ? await fetchNzb(config, settings, fingerprint, candidate, indexer, flight.signal, flight.queued.signal)
      : ({ kind: 'blocked', reason: block! } as const)
    flight.queued = undefined
    if (step.kind === 'cancelled' || cancelled()) return VERIFY_CANCELLED
    if (step.kind === 'withdrawn') break
    if (step.kind === 'blocked') {
      reason ??= step.reason
      stopped.add(candidate.indexer_id)
      continue
    }
    fetched++
    const at = parts().now()
    if (step.kind === 'fetched') {
      const grade = gradeNzb(step.files, source.files)
      const { store } = parts()
      const sha256 = await store.storeNzb(step.nzb)
      if (cancelled()) return VERIFY_CANCELLED
      saveCheck(fingerprint, source.id, candidate.entry_id, checkOf(grade, at, sha256), store)
      logGrade(indexer, grade)
      parts().failures.delete(key)
      continue
    }
    const { failure } = step
    const unreadable = failure.code === 'invalid_response'
    if (failure.scope === 'prowlarr' && !unreadable) {
      rememberFailure(key, failure)
      break
    }
    saveCheck(fingerprint, source.id, candidate.entry_id, {
      at,
      proof: 'unverified',
      files_matched: 0,
      names_matched: 0,
      files_expected: videos,
      sizes_known: false,
      unavailable: {
        code: failure.code,
        retry_at: unreadable ? at + UNREADABLE_RETRY_MS : retryTime(channelOf(candidate.indexer_id), failure, at),
      },
    })
    if (unreadable) continue
    // The indexer refused or could not answer: nothing more is fetched from it, and nothing is concluded.
    stopped.add(candidate.indexer_id)
    parts().warnings.warn(
      `fetch:${candidate.indexer_id}`,
      `Prowlarr NZB fetch from ${indexer} failed: ${failure.message}`,
    )
  }
  return { fetched, ...(!fetched && reason ? { reason } : {}) }
}

function sharedVerify(
  config: Config,
  settings: ProwlarrSettings,
  fingerprint: string,
  source: PrivateSource,
  limit: number,
  loose: boolean,
): Promise<VerifyResult> {
  const key = sourceKey(fingerprint, source.id)
  const running = parts().verifies.get(key)
  if (running) {
    if (!loose) running.loose = false
    if (running.limit >= limit && !running.withdrawn) return running.promise
    return running.promise.then(async first => {
      if (first.cancelled || first.unconfigured || first.fetched >= limit) return first
      const rest = await sharedVerify(config, settings, fingerprint, source, limit - first.fetched, loose)
      return { ...rest, fetched: first.fetched + rest.fetched }
    })
  }
  return parts().verifies.start(key, { background: false, limit, loose }, flight =>
    runVerify(flight, config, settings, fingerprint, source).catch((error: unknown): VerifyResult => {
      rememberFailure(key, requestFailure(error, 'NZB check', 'prowlarr'))
      return { fetched: 0 }
    }),
  ).promise
}

export async function verifySource(
  config: Config,
  source: PrivateSource,
  { limit, cancellable = false }: { limit: number; cancellable?: boolean },
): Promise<UsenetSourceOutcome> {
  const settings = connectionFor(config, source.id)
  if (!settings) return outcomeOf(config, '', source.id, { unconfigured: NOT_SET_UP })
  const fingerprint = prowlarrFingerprint(settings)
  noteSource(fingerprint, source)
  if (!(limit > 0)) return outcomeOf(config, fingerprint, source.id, {})
  const verified = await sharedVerify(config, settings, fingerprint, source, limit, cancellable)
  return outcomeOf(config, fingerprint, source.id, verified)
}

export async function resolveSource(
  config: Config,
  source: PrivateSource,
  context: UsenetSearchContext,
  {
    limit = 0,
    refresh = false,
    background = false,
    cancellable = false,
  }: { limit?: number; refresh?: boolean; background?: boolean; cancellable?: boolean } = {},
): Promise<UsenetSourceOutcome> {
  const settings = connectionFor(config, source.id)
  if (!settings) return outcomeOf(config, '', source.id, { unconfigured: NOT_SET_UP })
  const key = sourceKey(prowlarrFingerprint(settings), source.id)
  const call: ResolveCall = { cancellable, withdrawn: false }
  const calls = parts().resolving.get(key) ?? new Set<ResolveCall>()
  parts().resolving.set(key, calls.add(call))
  try {
    let searched = await searchSource(config, source, context, { background, refresh, cancellable })
    // Only a background search that this call joined can have held an indexer back for its daily limit.
    if (searched.deferredIndexers && !background && !call.withdrawn)
      searched = await searchSource(config, source, context, { cancellable, alsoAsk: searched.deferredIndexers })
    const { state } = searched.availability
    const unproven = state === 'unverified' || (refresh && (state === 'no_match' || state === 'lookup_failed'))
    const failing = rememberedFailure(key) !== undefined
    const done = background || !(limit > 0) || searched.cancelled || call.withdrawn || !unproven || failing
    if (done) return searched
    const verified = await verifySource(config, source, { limit, cancellable })
    return {
      ...verified,
      queries: searched.queries,
      deferred: searched.deferred,
      ...(searched.deferredUntil ? { deferredUntil: searched.deferredUntil } : {}),
    }
  } finally {
    calls.delete(call)
    if (!calls.size) parts().resolving.delete(key)
  }
}

/** An NZB already being fetched is fetched to the end, graded and stored: its grab is spent. */
export function cancelSourceCheck(config: Config, sourceId: string): void {
  const settings = connectionFor(config, sourceId)
  if (!settings) return
  const key = sourceKey(prowlarrFingerprint(settings), sourceId)
  for (const call of parts().resolving.get(key) ?? []) if (call.cancellable) call.withdrawn = true
  if (parts().searches.get(key)?.loose) parts().searches.cancel(key)
  const check = parts().verifies.get(key)
  if (check?.loose) {
    check.withdrawn = true
    check.queued?.abort()
  }
}

export function searchSnapshot(config: Config, sourceId: string): UsenetSearchSnapshot {
  const settings = connectionFor(config, sourceId)
  if (!settings)
    return { availability: notConfigured(sourceId, NOT_SET_UP), checkedAt: 0, stale: false, running: false }
  return snapshotOf(config, prowlarrFingerprint(settings), sourceId, parts().now())
}

function sendable(fingerprint: string, sourceId: string, entryId: string): PeekedCandidate | undefined {
  const candidates = parts().store.peek(fingerprint, sourceId)?.candidates
  const candidate = candidates?.find(entry => entry.entry_id === entryId)
  return candidate && !candidate.rejected && candidate.check && !candidate.check.unavailable ? candidate : undefined
}

export function chosenSearchCandidate(
  config: Config,
  sourceId: string,
  entryId: string,
): UsenetHashAvailability | undefined {
  const settings = connectionFor(config, sourceId)
  const candidate = settings ? sendable(prowlarrFingerprint(settings), sourceId, entryId) : undefined
  return candidate && matchAvailability(sourceId, candidate)
}

/**
 * When the stored bytes were evicted, the NZB is fetched once more and returned only when it proves as much as the one
 * checked.
 */
export async function searchNzbBytes(
  config: Config,
  sourceId: string,
  entryId: string,
  files: SourceFile[] | undefined = parts().sourceFiles.get(sourceId),
): Promise<Uint8Array> {
  const settings = prowlarrSettings(config)
  if (!settings) throw new Error('Prowlarr is no longer configured.')
  const fingerprint = prowlarrFingerprint(settings)
  const candidate = sendable(fingerprint, sourceId, entryId)
  const check = candidate?.check
  if (!candidate || !check) throw new Error(NZB_UNKNOWN)
  const current = parts().epoch.stamp()
  const stored = check.nzb_sha256 ? await parts().store.readForSend(check.nzb_sha256) : null
  const latest = sendable(fingerprint, sourceId, entryId)?.check
  if (!current() || !latest || latest.nzb_sha256 !== check.nzb_sha256 || latest.proof !== check.proof)
    throw new Error(NZB_UNKNOWN)
  if (stored) return stored

  const step = await fetchNzb(config, settings, fingerprint, candidate, candidate.indexer, new AbortController().signal)
  if (step.kind === 'blocked') throw new Error(`The checked NZB has to be fetched again first. ${step.reason}`)
  if (step.kind === 'failed')
    throw new Error(`The checked NZB could not be fetched again (${step.failure.message}). Re-run the review.`)
  if (step.kind !== 'fetched' || !current()) throw new Error(NZB_UNKNOWN)
  const sha256 = nzbSha256(step.nzb)
  if (sha256 === check.nzb_sha256) {
    await parts().store.storeNzb(step.nzb, sha256)
    return step.nzb
  }
  const grade = files?.length ? gradeNzb(step.files, files) : undefined
  if (grade) {
    const { store, now } = parts()
    const kept = await store.storeNzb(step.nzb, sha256)
    if (!current()) throw new Error(NZB_UNKNOWN)
    saveCheck(fingerprint, sourceId, entryId, checkOf(grade, now(), kept), store)
    logGrade(candidate.indexer, grade)
    if (grade.proof === check.proof) return step.nzb
  } else saveCheck(fingerprint, sourceId, entryId, undefined)
  throw new Error(NZB_CHANGED)
}

export function rejectSearchCandidate(config: Config, sourceId: string, entryId: string): boolean {
  const fingerprint = connectionFingerprint(config)
  const record = fingerprint ? parts().store.get(fingerprint, sourceId) : undefined
  const candidate = record?.candidates.find(entry => entry.entry_id === entryId)
  if (!record || !candidate) return false
  if (!candidate.rejected) {
    candidate.rejected = { at: parts().now(), reason: 'import_mismatch' }
    parts().store.put(record, { durable: true })
  }
  return true
}

export function prowlarrIndexerUsage(config: Config): ProwlarrIndexerUsage[] {
  const settings = prowlarrSettings(config)
  if (!settings) return []
  const fingerprint = prowlarrFingerprint(settings)
  const listed = knownUsenetIndexers(settings)
  const now = parts().now()
  const limit = config.prowlarr_fetch_limit
  return (listed ?? knownIndexers(fingerprint) ?? []).map(indexer => {
    const left = limit > 0 ? Math.max(0, limit - parts().store.usage(fingerprint, indexer.id, now).fetches) : null
    const paused = parts().scheduler.pausedUntil(channelOf(indexer.id)) - now
    return {
      indexer: indexerName(indexer),
      fetches_left: left,
      ...(left === 0
        ? {
            next_fetch_seconds: seconds(
              parts().store.nextAvailableAt(fingerprint, indexer.id, 'fetch', limit, now) - now,
            ),
          }
        : {}),
      ...(paused > 0 ? { paused_seconds: seconds(paused) } : {}),
    }
  })
}

export function backgroundSearchesSpent(
  config: Config,
  sourceId: string,
  indexers: ProwlarrIndexer[],
  now = parts().now(),
): boolean {
  const settings = connectionFor(config, sourceId)
  if (!settings || !indexers.length) return false
  const fingerprint = prowlarrFingerprint(settings)
  return indexers.every(indexer => {
    const limit = searchLimit(config, indexer)
    return limit > 0 && parts().store.usage(fingerprint, indexer.id, now).searches >= limit
  })
}

export function usenetSearchPauses(): ChannelPause[] {
  return parts().scheduler.pauses()
}
