import { forEachBounded } from './concurrency.js'
import { log } from './logging.js'
import { liveChanged } from './live-changes.js'
import {
  ProwlarrError,
  knownProwlarrIndexers,
  prowlarrFingerprint,
  prowlarrIndexers,
  prowlarrSettings,
  type ProwlarrIndexer,
} from './prowlarr.js'
import { releaseForbidden, releaseIgnored } from '../shared/download-plan.js'
import { seasonStatus, type StatusKind } from '../shared/season-status.js'
import { cachedHashState, usenetProviderPauses } from './usenet.js'
import { sendRoutes } from '../shared/send-routes.js'
import { fileListSources, resolveUsenetCopies, searchInBackground, sourceLookups } from './usenet-copies.js'
import { usenetParts } from './usenet-runtime.js'
import { backgroundSearchesSpent, searchSnapshot, type UsenetSourceOutcome } from './usenet-search.js'
import type { ProwlarrSearchStatus, UsenetPrefetchProgress, UsenetSearchSummary } from '../shared/contracts.js'
import type { UsenetUnitState } from '../shared/usenet-contracts.js'
import type { Config, PrivateSource, Release, ResultItem } from './types.js'

/**
 * All provider traffic goes through the resolver's cache, rate limiter and pauses. The search stage never fetches an
 * NZB.
 */

export const SWEEP_CONCURRENCY = { entries: 4, sources: 3 } as const

const idle = (): UsenetPrefetchProgress => ({ running: false, checked: 0, total: 0 })

export class SweepParts {
  readonly enabled: boolean
  readonly now: () => number
  epoch = 0
  #progress = idle()

  get progress(): UsenetPrefetchProgress {
    return this.#progress
  }

  set progress(progress: UsenetPrefetchProgress) {
    this.#progress = progress
    liveChanged('status')
  }

  constructor(options: { enabled: boolean; now: () => number }) {
    this.enabled = options.enabled
    this.now = options.now
  }

  start(config: Config, results: ResultItem[], reason: string): void {
    const epoch = this.stop()
    if (!this.enabled) return
    const stages = { hashes: usenetPrefetchEligible(config), search: usenetSearchSweepEligible(config) }
    if (!stages.hashes && !stages.search) return
    void runSweep(this, epoch, config, results, reason, stages)
  }

  stop(): number {
    this.progress = idle()
    return ++this.epoch
  }
}

export function usenetPrefetchProgress(): UsenetPrefetchProgress {
  const { progress, now: clock } = usenetParts().sweep
  if (!progress.running) return idle()
  const now = clock()
  const paused = usenetProviderPauses().map(pause => ({
    provider: { id: pause.channel, label: pause.label },
    resume_in_seconds: Math.max(1, Math.ceil((pause.until - now) / 1000)),
    rate_limited: pause.reason === 'rate_limited',
  }))
  return {
    ...progress,
    ...(progress.search ? { search: { ...progress.search } } : {}),
    ...(paused.length ? { paused } : {}),
  }
}

export function usenetPrefetchEligible(config: Config): boolean {
  const { usenetReady, lookupBlocked } = sendRoutes(config)
  return usenetReady && lookupBlocked.hash === null
}

export function usenetSearchSweepEligible(config: Config): boolean {
  const { usenetReady, readiness } = sendRoutes(config)
  return config.prowlarr_background_search && usenetReady && readiness.prowlarr
}

const STATUS_PRIORITY: Record<StatusKind, number> = {
  missing: 0,
  partial: 0,
  review: 0,
  upgrade: 1,
  best: 2,
  ignored: 1,
}

export function prefetchPlan(results: ResultItem[]): { key: string; releases: Release[] }[] {
  const skipped = (result: ResultItem, release: Release) => releaseIgnored(result, release) || releaseForbidden(release)
  return results
    .map((result, index) => ({ result, index, priority: STATUS_PRIORITY[seasonStatus(result).kind] }))
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .map(({ result }) => ({
      key: result.key,
      releases: (result.releases || [])
        .filter(release => !skipped(result, release))
        .sort((left, right) => Number(left.kind !== 'best') - Number(right.kind !== 'best')),
    }))
    .filter(entry => entry.releases.length > 0)
}

interface SearchItem {
  source: PrivateSource
  release: Release
  result: ResultItem | undefined
}

function searchItems(
  config: Config,
  plan: ReturnType<typeof prefetchPlan>,
  results: ResultItem[],
  hashState: (hash: string) => UsenetUnitState | undefined,
): SearchItem[] {
  const lookups = sourceLookups(config)
  const byKey = new Map(results.map(result => [result.key, result]))
  const seen = new Set<string>()
  const items: SearchItem[] = []
  for (const entry of plan) {
    const result = byKey.get(entry.key)
    for (const release of entry.releases) {
      for (const source of fileListSources(config, release, hashState, lookups)) {
        if (seen.has(source.id)) continue
        seen.add(source.id)
        items.push({ source, release, result })
      }
    }
  }
  return items
}

async function sweepIndexers(config: Config): Promise<ProwlarrIndexer[] | { error: string }> {
  const settings = prowlarrSettings(config)
  if (!settings) return { error: 'Prowlarr is not set up' }
  try {
    return (await prowlarrIndexers(settings)).filter(indexer => indexer.protocol === 'usenet')
  } catch (error) {
    return { error: error instanceof ProwlarrError ? error.message : 'the indexer list could not be read' }
  }
}

interface SweepRun {
  sweep: SweepParts
  ownsProgress: () => boolean
  config: Config
}

async function runSweep(
  sweep: SweepParts,
  epoch: number,
  config: Config,
  results: ResultItem[],
  reason: string,
  stages: { hashes: boolean; search: boolean },
): Promise<void> {
  const ownsProgress = () => epoch === sweep.epoch
  const run: SweepRun = { sweep, ownsProgress, config }
  const plan = prefetchPlan(results)
  const releases = plan.reduce((total, entry) => total + entry.releases.length, 0)
  if (!releases || !ownsProgress()) return
  const indexers = stages.search ? sweepIndexers(config) : undefined
  const states = new Map<string, UsenetUnitState>()
  let hashProgress = { checked: 0, total: 0 }
  try {
    if (stages.hashes) {
      const started = sweep.now()
      sweep.progress = { running: true, checked: 0, total: releases }
      log('INFO', `Usenet availability prefetch started (${releases} releases; ${reason})`)
      const checked = await hashStage(run, plan, results, states)
      if (!ownsProgress()) return
      log(
        'INFO',
        `Usenet availability prefetch finished (${checked} releases in ${((sweep.now() - started) / 1000).toFixed(0)}s)`,
      )
      hashProgress = { checked, total: releases }
    }
    if (!indexers) return
    const listed = await indexers
    if (!ownsProgress()) return
    if (!Array.isArray(listed)) {
      log('WARNING', `Prowlarr background search skipped: ${listed.error}`)
      return
    }
    if (!listed.length) {
      log('INFO', 'Prowlarr background search skipped: Prowlarr has no Usenet indexer')
      return
    }
    const due = searchItems(config, plan, results, hash => states.get(hash)).filter(item => {
      const snapshot = searchSnapshot(config, item.source.id)
      return snapshot.stale && !snapshot.running
    })
    if (due.length) await searchStage(run, due, listed, hashProgress)
  } catch {
    if (ownsProgress()) log('WARNING', 'Usenet availability prefetch failed')
  } finally {
    if (ownsProgress()) sweep.progress = idle()
  }
}

async function hashStage(
  { sweep, ownsProgress, config }: SweepRun,
  plan: ReturnType<typeof prefetchPlan>,
  results: ResultItem[],
  states: Map<string, UsenetUnitState>,
): Promise<number> {
  const total = plan.reduce((sum, entry) => sum + entry.releases.length, 0)
  const byKey = new Map(results.map(result => [result.key, result]))
  const lookups = sourceLookups(config)
  let checked = 0
  await forEachBounded(
    plan,
    SWEEP_CONCURRENCY.entries,
    async entry => {
      const result = byKey.get(entry.key)
      const answers = await resolveUsenetCopies(
        config,
        entry.releases.map(release => ({ release, result, intent: 'sweep' as const })),
        lookups,
      )
      if (!ownsProgress()) return
      for (const answer of answers) for (const hash of answer.hashes) if (hash.hash) states.set(hash.hash, hash.state)
      checked += entry.releases.length
      sweep.progress = { running: true, checked, total }
    },
    () => !ownsProgress(),
  )
  return checked
}

type Tally = Omit<UsenetSearchSummary, 'finished_at' | 'queries'>

function countOutcome(tally: Tally, outcome: UsenetSourceOutcome): void {
  if (outcome.deferred) tally.deferred++
  const sent = outcome.queries.some(entry => entry.count > 0)
  const { state, candidate_count } = outcome.availability
  if (!sent && (outcome.deferred || state !== 'lookup_failed')) return
  tally.searched++
  if (candidate_count) tally.with_candidates++
  else if (state === 'lookup_failed') tally.failed++
  else tally.without_candidates++
}

async function searchStage(
  { sweep, ownsProgress, config }: SweepRun,
  due: SearchItem[],
  indexers: ProwlarrIndexer[],
  hashProgress: { checked: number; total: number },
): Promise<void> {
  const report = (checked: number) => {
    sweep.progress = { running: true, ...hashProgress, search: { checked, total: due.length } }
  }
  report(0)
  const started = sweep.now()
  log('INFO', `Prowlarr background search started (${due.length} release(s); ${indexers.length} Usenet indexer(s))`)
  const tally: Tally = { searched: 0, with_candidates: 0, without_candidates: 0, failed: 0, deferred: 0 }
  const queries = new Map<string, number>()
  let finished = 0
  let spentFrom: number | undefined
  let cancelled = false
  await forEachBounded(
    due,
    SWEEP_CONCURRENCY.sources,
    async (item, index) => {
      if (backgroundSearchesSpent(config, item.source.id, indexers)) {
        spentFrom = index
        return
      }
      const outcome = await searchInBackground(config, item)
      if (outcome.cancelled) cancelled = true
      if (!ownsProgress() || cancelled) return
      countOutcome(tally, outcome)
      for (const entry of outcome.queries) queries.set(entry.indexer, (queries.get(entry.indexer) ?? 0) + entry.count)
      report(++finished)
    },
    () => spentFrom !== undefined || cancelled || !ownsProgress(),
  )
  if (spentFrom !== undefined) tally.deferred += due.length - spentFrom
  const settings = prowlarrSettings(config)
  if (!ownsProgress() || cancelled || !settings) return
  const summary: UsenetSearchSummary = {
    finished_at: new Date(sweep.now()).toISOString(),
    ...tally,
    queries: [...queries].map(([indexer, count]) => ({ indexer, count })),
  }
  usenetParts().search.store.setSummary(summary, prowlarrFingerprint(settings))
  const sent = summary.queries.map(entry => `${entry.indexer} ${entry.count}`).join(', ') || 'none'
  log(
    'INFO',
    `Prowlarr background search finished (${tally.searched} release(s) searched: ${tally.with_candidates} with candidates, ${tally.without_candidates} without, ${tally.failed} failed; ${tally.deferred} deferred by the daily search limit; queries: ${sent}; ${((sweep.now() - started) / 1000).toFixed(0)}s)`,
  )
}

export function usenetSearchStatus(config: Config, results: ResultItem[]): ProwlarrSearchStatus {
  const settings = prowlarrSettings(config)
  if (!settings) return { eligible_sources: 0, pending_sources: 0, usenet_indexers: 0 }
  const indexers = knownProwlarrIndexers(settings)?.filter(indexer => indexer.protocol === 'usenet') ?? []
  const sources = results.length
    ? searchItems(config, prefetchPlan(results), results, hash => cachedHashState(config, hash))
    : []
  const summary = usenetParts().search.store.summary()
  return {
    eligible_sources: sources.length,
    pending_sources: sources.filter(item => searchSnapshot(config, item.source.id).stale).length,
    usenet_indexers: indexers.length,
    ...(summary ? { summary } : {}),
  }
}
