import type { Config } from './types.js'
import { credentialsProblem } from './config.js'
import { HttpError } from './http-error.js'
import { log } from './logging.js'
import { formatDateTime } from '../shared/datetime-format.js'
import { INFO_HASH_PATTERN } from '../shared/ids.js'
import type {
  UsenetAvailabilityResult,
  UsenetHashAvailability,
  UsenetProvider,
  UsenetSource,
  UsenetUnitState,
} from '../shared/usenet-contracts.js'
import type { SourceFile } from './source-files.js'
import { retryDue } from './usenet-search-state.js'
import { searchNzbBytes, usenetSearchPauses } from './usenet-search.js'
import { LOOKUP_TIMEOUT_MS } from './indexer-http.js'
import {
  NZB_TIMEOUT_MS,
  ProviderNzbError,
  type ProviderLookup,
  type ProviderSettings,
  type UsenetMatch,
} from './usenet-provider-types.js'
import { PersistentUsenetCache, providerFingerprint, usenetCacheKey } from './usenet-cache.js'
import { providerSettings, USENET_PROVIDER_IDS, USENET_PROVIDERS } from './usenet-providers.js'
import { usenetParts } from './usenet-runtime.js'
import { FlightTable, LookupEpoch, WarningThrottle, type Flight, type Running } from './lookup-flights.js'
import {
  LookupScheduler,
  ProviderPausedError,
  TRANSIENT_CODES,
  type ChannelPause,
  type LookupOutcome,
  type LookupPacing,
} from './usenet-scheduler.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const POSITIVE_TTL_MS = 7 * DAY
const NEGATIVE_TTL_STEPS_MS = [HOUR, 6 * HOUR, DAY, 7 * DAY]
const PROCESSING_TTL_MS = 10 * MINUTE
const FAILURE_TTL_MS = MINUTE
const REMOVED_NZB_MS = DAY
const LOOKUP_GUARD_MS = LOOKUP_TIMEOUT_MS + 5_000
const NZB_GUARD_MS = NZB_TIMEOUT_MS + 5_000
export const FILE_NAME_LIMIT = 200
const BACKGROUND_ATTEMPTS = 3

const connectionFingerprints = (config: Config) =>
  Object.fromEntries(
    USENET_PROVIDER_IDS.map(provider => [
      provider,
      providerFingerprint(provider, USENET_PROVIDERS[provider].connection(config)),
    ]),
  ) as Record<UsenetProvider, string>

export class HashLookupParts {
  readonly scheduler: LookupScheduler
  readonly cache: PersistentUsenetCache
  readonly now: () => number
  readonly fetch: typeof fetch
  readonly warnings = new WarningThrottle({ now: () => this.now() })
  readonly epoch = new LookupEpoch()
  readonly lookups = new FlightTable<LookupResult>(this.epoch)
  readonly refreshes = new FlightTable<UsenetHashAvailability, RefreshExtras>(this.epoch)

  constructor(options: { now: () => number; fetch: typeof fetch; cacheFile?: string; pacing?: Partial<LookupPacing> }) {
    this.now = options.now
    this.fetch = options.fetch
    this.cache = new PersistentUsenetCache(options.cacheFile)
    this.scheduler = new LookupScheduler(options.pacing, this.now)
    for (const provider of USENET_PROVIDER_IDS) this.scheduler.describe(provider, USENET_PROVIDERS[provider].label)
  }

  invalidate(previous: Config | undefined, config: Config): void {
    this.epoch.invalidate()
    const fingerprints = connectionFingerprints(config)
    if (!credentialsProblem() && !config.lost_credentials.includes('amenzb_key'))
      this.cache.retainCompatible(fingerprints)
    const before = previous && connectionFingerprints(previous)
    for (const provider of USENET_PROVIDER_IDS)
      if (!USENET_PROVIDERS[provider].usable(config) || before?.[provider] !== fingerprints[provider]) {
        this.scheduler.reset(provider)
        this.cache.retryFailures(provider)
      }
  }

  flush(): boolean {
    return this.cache.flush()
  }

  retain(hashes: ReadonlySet<string>): number {
    return this.cache.retainHashes(hashes)
  }

  discard(): void {
    this.epoch.invalidate()
    this.cache.reset()
  }
}

const parts = (): HashLookupParts => usenetParts().hash

export function usenetProviderPauses(): ChannelPause[] {
  return [...parts().scheduler.pauses(), ...usenetSearchPauses()]
}

function logProviderFailure(provider: UsenetProvider, message: string): void {
  parts().warnings.warn(provider, `Usenet provider lookup failed (${provider}): ${message}`)
}

function unexpectedFailure(provider: UsenetProvider, error: unknown): ProviderLookup {
  logProviderFailure(provider, error instanceof Error ? error.message.slice(0, 160) : 'unknown error')
  return { kind: 'failed', code: 'network', message: 'Provider lookup failed' }
}

interface RefreshExtras {
  refresh: boolean
}
type LookupResult = { kind: 'settled'; lookup: ProviderLookup; checkedAt: number } | typeof CANCELLED
const CANCELLED = { kind: 'cancelled' } as const

function ttlFor(lookup: ProviderLookup, negativeStreak = 1): number {
  if (lookup.kind === 'match') return POSITIVE_TTL_MS
  if (lookup.kind === 'processing') return PROCESSING_TTL_MS
  if (lookup.kind === 'no_match')
    return NEGATIVE_TTL_STEPS_MS[Math.min(Math.max(negativeStreak, 1), NEGATIVE_TTL_STEPS_MS.length) - 1]
  return FAILURE_TTL_MS
}

const UNEXPECTED: LookupOutcome = { kind: 'failed', code: 'network' }

async function runLookup(
  flight: Flight<LookupResult>,
  provider: UsenetProvider,
  settings: ProviderSettings,
  hash: string,
): Promise<ProviderLookup | { kind: 'cancelled' }> {
  const { signal } = flight
  for (let attempt = 1; ; attempt++) {
    let answer: ProviderLookup
    try {
      answer = await flight.wait(
        parts().scheduler.schedule({
          channel: provider,
          background: flight.background,
          signal,
          guardMs: LOOKUP_GUARD_MS,
          work: () => USENET_PROVIDERS[provider].lookup(settings, hash, parts().fetch),
          outcome: settled => (settled.ok ? settled.value : UNEXPECTED),
        }),
      )
    } catch (error) {
      if (error instanceof ProviderPausedError) return parts().scheduler.pausedFailure(provider, error.until)
      if (signal.aborted) return CANCELLED
      answer = unexpectedFailure(provider, error)
    }
    const retry =
      answer.kind === 'failed' &&
      flight.background &&
      attempt < BACKGROUND_ATTEMPTS &&
      TRANSIENT_CODES.has(answer.code) &&
      parts().scheduler.isPaused(provider)
    if (!retry) return answer
  }
}

async function providerLookup(
  config: Config,
  provider: UsenetProvider,
  hash: string,
  refresh: boolean,
  background: boolean,
): Promise<LookupResult> {
  const current = parts().epoch.stamp()
  const result = await sharedLookup(config, provider, hash, refresh, background)
  // While the settings stand, only a refresh of the same hash cancels a lookup, and its answer serves both.
  const replaced = result.kind === 'cancelled' && current()
  return replaced ? providerLookup(config, provider, hash, false, background) : result
}

async function sharedLookup(
  config: Config,
  provider: UsenetProvider,
  hash: string,
  refresh: boolean,
  background: boolean,
): Promise<LookupResult> {
  const connection = providerSettings(config, provider)
  if (!connection)
    return {
      kind: 'settled',
      lookup: { kind: 'failed', code: 'invalid_config', message: 'Provider is not enabled or not configured' },
      checkedAt: 0,
    }
  const fingerprint = providerFingerprint(provider, connection)
  const key = usenetCacheKey(provider, fingerprint, hash)
  if (!refresh) {
    const running = parts().lookups.join(key, background)
    if (running) return running.promise
    const hit = parts().cache.get(key)
    if (hit?.failure && !retryDue(hit.lastAttemptAt, hit.retryAt, parts().now()))
      return { kind: 'settled', lookup: hit.failure, checkedAt: 0 }
    if (hit?.lookup && !hit.failure && parts().now() - hit.checkedAt < ttlFor(hit.lookup, hit.negativeStreak))
      return { kind: 'settled', lookup: hit.lookup, checkedAt: hit.checkedAt }
  }
  return parts().lookups.start(key, { background }, flight =>
    runLookup(flight, provider, { ...connection, signal: flight.signal }, hash).then((answer): LookupResult => {
      if (answer.kind === 'cancelled' || !flight.current) return CANCELLED
      const at = parts().now()
      const previous = parts().cache.get(key)
      const gone = previous?.removed
      const removed = gone && at >= gone.at && at - gone.at < REMOVED_NZB_MS ? gone : undefined
      const stillListed = answer.kind === 'match' && answer.match.entry_id === removed?.entry_id
      const lookup: ProviderLookup = stillListed ? { kind: 'no_match' } : answer
      if (lookup.kind === 'failed') {
        logProviderFailure(provider, lookup.message)
        const retryAt =
          at + Math.max(FAILURE_TTL_MS, lookup.retry_after_ms || 0, parts().scheduler.pausedUntil(provider) - at)
        parts().cache.set(
          {
            provider,
            fingerprint,
            hash,
            checkedAt: previous?.checkedAt || 0,
            lastAttemptAt: at,
            retryAt,
            ...(previous?.lookup ? { lookup: previous.lookup } : {}),
            failure: lookup,
            ...(previous?.negativeStreak ? { negativeStreak: previous.negativeStreak } : {}),
            ...(removed ? { removed } : {}),
          },
          connection,
        )
        flight.abort()
        return { kind: 'settled', lookup, checkedAt: 0 }
      }
      const absences = previous?.negativeStreak ?? 0
      const negativeStreak = lookup.kind !== 'no_match' ? 0 : refresh ? Math.max(absences, 1) : absences + 1
      parts().cache.set(
        {
          provider,
          fingerprint,
          hash,
          checkedAt: at,
          lastAttemptAt: at,
          retryAt: 0,
          lookup,
          ...(negativeStreak ? { negativeStreak } : {}),
          ...(removed && lookup.kind !== 'match' ? { removed } : {}),
        },
        connection,
      )
      return { kind: 'settled', lookup, checkedAt: at }
    }),
  ).promise
}

function hashState(provider: UsenetProvider, lookup: ProviderLookup): Omit<UsenetHashAvailability, 'hash'> {
  switch (lookup.kind) {
    case 'match':
      return {
        state: 'available',
        provider,
        entry_id: lookup.match.entry_id,
        ...(lookup.match.title ? { title: lookup.match.title } : {}),
        ...(typeof lookup.match.total_bytes === 'number' ? { total_bytes: lookup.match.total_bytes } : {}),
        files_known: lookup.match.files_complete,
        ...(lookup.match.file_count !== undefined ? { file_count: lookup.match.file_count } : {}),
        ...(lookup.match.files
          ? { file_count: lookup.match.files.length, file_names: lookup.match.files.map(file => file.name) }
          : {}),
      }
    case 'processing':
    case 'no_match':
      return { state: lookup.kind, provider }
    case 'failed':
      return {
        state: 'lookup_failed',
        provider,
        error_code: lookup.code,
        error: lookup.message.slice(0, 200),
      }
  }
}

export function availabilityMetadata(
  states: UsenetHashAvailability[],
): Pick<UsenetAvailabilityResult, 'checked_at' | 'stale' | 'refreshing' | 'refresh_error'> {
  const times = states
    .map(state => state.checked_at)
    .filter((time): time is string => Boolean(time))
    .sort()
  const errors = [
    ...new Set(states.map(state => state.refresh_error).filter((error): error is string => Boolean(error))),
  ]
  return {
    checked_at: times[0] || '',
    stale: states.some(state => state.stale === true),
    refreshing: states.some(state => state.refreshing === true),
    ...(errors.length ? { refresh_error: errors.join('; ').slice(0, 200) } : {}),
  }
}

function withoutMatch(
  hash: string,
  queried: UsenetHashAvailability[],
  absent: 'no_match' | 'not_checked',
): UsenetHashAvailability {
  const checked = [
    ...new Set(
      queried
        .filter(state => state.state === 'no_match' || state.state === 'processing')
        .map(state => state.provider)
        .filter((provider): provider is UsenetSource => Boolean(provider)),
    ),
  ]
  const metadata = { ...availabilityMetadata(queried), ...(checked.length ? { providers_checked: checked } : {}) }
  if (!queried.length) return { hash, state: 'not_configured', ...availabilityMetadata(queried) }
  const failed = queried.filter(state => state.state === 'lookup_failed')
  if (failed.length) return { ...failed[0], hash, providers_failed: failed.map(state => state.provider!), ...metadata }
  const processing = queried.find(state => state.state === 'processing')
  if (processing) return { ...processing, hash, ...metadata }
  return { hash, state: absent, ...metadata }
}

export const isoTime = (time: number | undefined): string => (time ? new Date(time).toISOString() : '')

export async function resolveUsenetHash(
  config: Config,
  hash: string,
  refresh = false,
  background = false,
): Promise<UsenetHashAvailability> {
  if (!INFO_HASH_PATTERN.test(hash)) return { hash, state: 'unsupported_hash' }
  return refresh
    ? sharedRefresh(config, hash, true, background).promise
    : walkHashIndexers(config, hash, false, background)
}

async function walkHashIndexers(
  config: Config,
  hash: string,
  refresh: boolean,
  background: boolean,
  ownsWork = () => true,
): Promise<UsenetHashAvailability> {
  const cancelled: UsenetHashAvailability = {
    hash,
    state: 'lookup_failed',
    error_code: 'network',
    error: 'lookup cancelled',
  }
  const current = parts().epoch.stamp()
  const queried: UsenetHashAvailability[] = []
  for (const provider of USENET_PROVIDER_IDS) {
    if (!USENET_PROVIDERS[provider].usable(config)) continue
    if (!ownsWork()) return cancelled
    const result = await providerLookup(config, provider, hash, refresh, background)
    if (result.kind === 'cancelled' || !current() || !ownsWork()) return cancelled
    const state = {
      ...hashState(provider, result.lookup),
      hash,
      checked_at: isoTime(result.checkedAt),
      stale: false,
      refreshing: false,
    }
    queried.push(state)
    if (state.state === 'available') return { ...state, ...availabilityMetadata(queried) }
  }
  return withoutMatch(hash, queried, 'no_match')
}

function configuredProviderKeys(config: Config, hash: string): { provider: UsenetProvider; key: string }[] {
  return USENET_PROVIDER_IDS.flatMap(provider => {
    const settings = providerSettings(config, provider)
    return settings ? [{ provider, key: usenetCacheKey(provider, providerFingerprint(provider, settings), hash) }] : []
  })
}

const refreshKey = (config: Config, hash: string): string =>
  [hash, ...configuredProviderKeys(config, hash).map(entry => entry.key)].join('|')

function sharedRefresh(
  config: Config,
  hash: string,
  refresh: boolean,
  background: boolean,
): Running<UsenetHashAvailability, RefreshExtras> {
  const key = refreshKey(config, hash)
  const running = parts().refreshes.join(key, background)
  if (running && (running.refresh || !refresh)) {
    if (!background) for (const entry of configuredProviderKeys(config, hash)) parts().lookups.join(entry.key, false)
    return running
  }
  return parts().refreshes.start(key, { background, refresh }, flight =>
    walkHashIndexers(config, hash, refresh, background, () => flight.current),
  )
}

function scheduleHashRefresh(config: Config, hash: string, refresh: boolean): void {
  if (!INFO_HASH_PATTERN.test(hash) || !configuredProviderKeys(config, hash).length) return
  void sharedRefresh(config, hash, refresh, false).promise.catch((error: unknown) =>
    log('WARNING', `Usenet availability refresh failed: ${error instanceof Error ? error.message : 'unknown error'}`),
  )
}

function hashSnapshot(config: Config, hash: string): { result: UsenetHashAvailability; needsRefresh: boolean } {
  if (!INFO_HASH_PATTERN.test(hash))
    return { result: { hash, state: 'unsupported_hash', stale: false, refreshing: false }, needsRefresh: false }
  const queried: UsenetHashAvailability[] = []
  let needsRefresh = false
  let unknown = false
  const now = parts().now()
  for (const { provider, key } of configuredProviderKeys(config, hash)) {
    const record = parts().cache.get(key)
    const stale = Boolean(
      record?.lookup && (record.failure || now - record.checkedAt >= ttlFor(record.lookup, record.negativeStreak)),
    )
    if (!record || ((stale || !record.lookup) && retryDue(record.lastAttemptAt, record.retryAt, now)))
      needsRefresh = true
    if (!record?.lookup && !record?.failure) unknown = true
    const observed = record?.lookup ?? record?.failure
    const state: UsenetHashAvailability = {
      ...(observed ? hashState(provider, observed) : { state: 'not_checked' }),
      hash,
      checked_at: isoTime(record?.checkedAt),
      stale,
      refreshing: parts().lookups.has(key),
      ...(record?.failure ? { refresh_error: record.failure.message.slice(0, 200) } : {}),
    }
    queried.push(state)
    if (state.state === 'available') return { result: { ...state, ...availabilityMetadata(queried) }, needsRefresh }
  }
  return { result: withoutMatch(hash, queried, unknown ? 'not_checked' : 'no_match'), needsRefresh }
}

export function observeUsenetHash(
  config: Config,
  hash: string,
  refresh: boolean,
  refreshed: Set<string>,
): UsenetHashAvailability {
  const snapshot = hashSnapshot(config, hash)
  if ((refresh || snapshot.needsRefresh) && !refreshed.has(hash)) {
    refreshed.add(hash)
    scheduleHashRefresh(config, hash, refresh)
  }
  return {
    ...snapshot.result,
    refreshing: snapshot.result.refreshing === true || parts().refreshes.has(refreshKey(config, hash)),
  }
}

export function aggregateHashStates(states: UsenetUnitState[]): UsenetUnitState {
  if (!states.length) return 'unsupported_hash'
  if (states.every(state => state === 'available')) return 'available'
  const outranking: UsenetUnitState[] = ['not_configured', 'unsupported_hash', 'lookup_failed']
  const decisive = outranking.find(state => states.includes(state))
  if (decisive) return decisive
  // An NZB check spends a download, so it is not offered while another torrent of the release has no NZB yet.
  if (states.includes('processing')) return states.includes('available') ? 'incomplete' : 'processing'
  if (states.includes('unverified')) return 'unverified'
  if (states.includes('available')) return 'incomplete'
  if (states.includes('not_checked')) return 'not_checked'
  return 'no_match'
}

export class UsenetSelectionError extends HttpError {
  constructor(status: 400 | 409, message: string) {
    super(status, message, { ok: false })
  }
}

function pausedSend(config: Config, provider: UsenetProvider, until: number): Error {
  const { label } = USENET_PROVIDERS[provider]
  const limited = parts().scheduler.pausedFailure(provider, until).code === 'rate_limited'
  const cause = limited ? `${label} is rate limiting requests` : `Requests to ${label} are failing`
  return new Error(`${cause}. Try again after ${formatDateTime(new Date(until), config.datetime_format)}.`)
}

async function fetchProviderCopy(
  config: Config,
  provider: UsenetProvider,
  settings: ProviderSettings,
  match: UsenetMatch,
): Promise<Uint8Array> {
  try {
    return await parts().scheduler.schedule({
      channel: provider,
      signal: new AbortController().signal,
      guardMs: NZB_GUARD_MS,
      work: () => USENET_PROVIDERS[provider].fetchNzb(settings, match, parts().fetch),
      outcome: settled => {
        if (settled.ok) return { kind: 'answered' }
        if (!(settled.error instanceof ProviderNzbError)) return undefined
        const { code, retryAfterMs, gone } = settled.error.failure
        return gone ? { kind: 'answered' } : { kind: 'failed', code, retry_after_ms: retryAfterMs }
      },
    }).result
  } catch (error) {
    throw error instanceof ProviderPausedError ? pausedSend(config, provider, error.until) : error
  }
}

/** Never trusts browser-supplied URLs. */
export async function fetchUsenetNzb(
  config: Config,
  provider: UsenetSource,
  entryId: string,
  sourceHash: string,
  files?: SourceFile[],
): Promise<Uint8Array> {
  if (provider === 'prowlarr') return searchNzbBytes(config, sourceHash, entryId, files)
  if (parts().scheduler.isPaused(provider)) throw pausedSend(config, provider, parts().scheduler.pausedUntil(provider))
  const result = await providerLookup(config, provider, sourceHash, false, false)
  const lookup = result.kind === 'settled' ? result.lookup : undefined
  if (lookup?.kind === 'failed' && lookup.code === 'rate_limited') throw new Error(lookup.message)
  if (lookup?.kind !== 'match' || lookup.match.entry_id !== entryId)
    throw new Error(
      'The provider mirror for this download is no longer available. Re-run the review before submitting.',
    )
  const settings = providerSettings(config, provider)
  if (!settings) throw new Error('The Usenet provider used by this plan is no longer configured')
  const { cache, now } = parts()
  try {
    return await fetchProviderCopy(config, provider, settings, lookup.match)
  } catch (error) {
    if (!(error instanceof ProviderNzbError && error.failure.gone)) throw error
    const at = now()
    const fingerprint = providerFingerprint(provider, settings)
    cache.set(
      {
        provider,
        fingerprint,
        hash: sourceHash,
        checkedAt: at,
        lastAttemptAt: at,
        retryAt: 0,
        lookup: { kind: 'no_match' },
        negativeStreak: 1,
        removed: { entry_id: entryId, at },
      },
      settings,
    )
    const { label } = USENET_PROVIDERS[provider]
    throw new Error(`${label} no longer has this NZB. Re-run the review to look for another copy.`, { cause: error })
  }
}
