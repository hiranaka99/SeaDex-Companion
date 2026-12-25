// Which settings invalidate what, in which order, and which sources the stores keep are decided here and nowhere else.

import { errorMessage } from '../shared/errors.js'
import { readOnlyConfig } from './config.js'
import { downloadRecords, importTracks, type OwnedDownloadRecord } from './download-store.js'
import { log } from './logging.js'
import { PrivateTorrentCache } from './private-sources.js'
import { ProwlarrIndexerList } from './prowlarr.js'
import { committedResults } from './current-results.js'
import { torrentHashes } from '../shared/download-plan.js'
import { PROWLARR_CONNECTION_KEYS } from '../shared/usenet-contracts.js'
import type { Config, ResultItem } from './types.js'
import { HashLookupParts } from './usenet.js'
import { SweepParts } from './usenet-prefetch.js'
import { USENET_PROVIDERS } from './usenet-providers.js'
import type { LookupPacing, LookupScheduler } from './usenet-scheduler.js'
import { SearchParts } from './usenet-search.js'
import type { UsenetSearchStore } from './usenet-search-store.js'

const HASH_INDEXER_KEYS = Object.values(USENET_PROVIDERS).flatMap(provider => provider.configKeys)
const USENET_ELIGIBILITY_KEYS = [
  'download_mode',
  'sabnzbd_url',
  'sabnzbd_key',
  'prowlarr_background_search',
  'prowlarr_search_limit',
  'tracker_mode',
] as const

export interface UsenetRuntimeOptions {
  now?: () => number
  fetch?: typeof fetch
  paths?: { cache?: string; search?: string; nzbs?: string }
  pacing?: { hashes?: Partial<LookupPacing>; search?: Partial<LookupPacing> }
  sweep?: boolean
}

export interface UsenetRuntime {
  readonly hashScheduler: LookupScheduler
  readonly searchScheduler: LookupScheduler
  readonly searchStore: UsenetSearchStore
  configChanged(previous: Config | undefined, config: Config): void
  resultsChanged(
    config: Config,
    results: ResultItem[],
    ledger: readonly OwnedDownloadRecord[] | undefined,
    reason: string,
  ): void
  shutdown(): void
  flush(): boolean
}

export interface UsenetParts {
  readonly fetch: typeof fetch
  readonly hash: HashLookupParts
  readonly search: SearchParts
  readonly indexers: ProwlarrIndexerList
  readonly privateSources: PrivateTorrentCache
  readonly sweep: SweepParts
}

/**
 * Anything not settled may still need its search record: a download that ends up not imported rejects the candidate it
 * was sent for.
 */
function activeRecord(record: OwnedDownloadRecord): boolean {
  if (record.removed_at) return false
  const imports = importTracks(record)
  if (imports.length) return imports.some(({ tracking }) => tracking.state !== 'imported')
  return record.last_phase !== 'complete' && record.last_phase !== 'seeding'
}

function liveSources(
  results: ResultItem[],
  ledger: readonly OwnedDownloadRecord[] | undefined,
): { hashes: Set<string>; sources?: Set<string> } {
  const releases = results.flatMap(result => result.releases || [])
  const hashes = new Set(releases.flatMap(release => torrentHashes(release)))
  if (!ledger) return { hashes }
  const sources = new Set([
    ...hashes,
    ...releases.flatMap(release => (release.private_sources || []).map(source => source.id)),
    ...ledger
      .filter(activeRecord)
      .flatMap(record => [record.source_hash, record.source_alias ?? ''])
      .filter(Boolean),
  ])
  return { hashes, sources }
}

export function readLedger(): readonly OwnedDownloadRecord[] | undefined {
  try {
    return downloadRecords()
  } catch {
    return undefined
  }
}

class Runtime implements UsenetRuntime {
  readonly parts: UsenetParts
  private shuttingDown = false

  constructor(options: UsenetRuntimeOptions = {}) {
    const now = options.now ?? (() => Date.now())
    const send: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    const { paths = {}, pacing = {} } = options
    this.parts = {
      fetch: send,
      hash: new HashLookupParts({ now, fetch: send, cacheFile: paths.cache, pacing: pacing.hashes }),
      search: new SearchParts({
        now,
        fetch: send,
        searchFile: paths.search,
        nzbDir: paths.nzbs,
        pacing: pacing.search,
      }),
      indexers: new ProwlarrIndexerList({ now, fetch: send }),
      privateSources: new PrivateTorrentCache({ now, fetch: send }),
      sweep: new SweepParts({ enabled: options.sweep ?? false, now }),
    }
  }

  get hashScheduler(): LookupScheduler {
    this.assertInUse()
    return this.parts.hash.scheduler
  }

  get searchScheduler(): LookupScheduler {
    this.assertInUse()
    return this.parts.search.scheduler
  }

  get searchStore(): UsenetSearchStore {
    this.assertInUse()
    return this.parts.search.store
  }

  configChanged(previous: Config | undefined, config: Config): void {
    this.assertInUse()
    const changed = (keys: readonly (keyof Config)[]) => !previous || keys.some(key => previous[key] !== config[key])
    const hashIndexers = changed(HASH_INDEXER_KEYS)
    if (hashIndexers) this.parts.hash.invalidate(previous, config)
    const prowlarr = changed(PROWLARR_CONNECTION_KEYS)
    if (prowlarr) {
      this.parts.privateSources.invalidate()
      this.parts.search.invalidate(config)
      this.parts.indexers.forget()
    }
    if (!previous) return
    if (hashIndexers || prowlarr || changed(USENET_ELIGIBILITY_KEYS))
      this.resultsChanged(config, committedResults().results, readLedger(), 'configuration saved')
  }

  resultsChanged(
    config: Config,
    results: ResultItem[],
    ledger: readonly OwnedDownloadRecord[] | undefined,
    reason: string,
  ): void {
    this.assertInUse()
    const { sweep } = this.parts
    sweep.stop()
    if (!sweep.enabled || this.shuttingDown) return
    this.retain(results, ledger)
    sweep.start(config, results, reason)
  }

  shutdown(): void {
    this.assertInUse()
    this.shuttingDown = true
    this.parts.sweep.stop()
  }

  flush(): boolean {
    this.assertInUse()
    const cacheSaved = this.parts.hash.flush()
    const searchSaved = this.parts.search.flush()
    return cacheSaved && searchSaved
  }

  discard(): void {
    this.parts.sweep.stop()
    this.parts.hash.discard()
    this.parts.search.discard()
    this.parts.privateSources.invalidate()
  }

  private retain(results: ResultItem[], ledger: readonly OwnedDownloadRecord[] | undefined): void {
    if (!results.length) return
    const { hashes, sources } = liveSources(results, ledger)
    const removed = this.parts.hash.retain(hashes)
    if (removed) log('INFO', `Usenet cache dropped ${removed} observation(s) for releases no longer in the results`)
    if (!sources) {
      log('WARNING', 'Usenet search records were not pruned: the download ledger could not be read')
      return
    }
    const dropped = this.parts.search.retain(sources)
    if (dropped) log('INFO', `Usenet search store dropped ${dropped} record(s) for releases no longer in the results`)
  }

  private assertInUse(): void {
    if (current !== this) throw new Error('This Usenet runtime was replaced by a newer one')
  }
}

let current: Runtime | undefined

function inUse(): Runtime {
  current ??= new Runtime()
  return current
}

export function usenetRuntime(): UsenetRuntime {
  return inUse()
}

/** Reads the settings as they are now: whoever asks may have started under settings saved over since. */
export function sweepCommittedResults(reason: string): void {
  usenetRuntime().resultsChanged(readOnlyConfig(), committedResults().results, readLedger(), reason)
}

const STARTUP_SWEEP_DELAY_MS = 30_000

export function scheduleStartupSweep(): void {
  setTimeout(() => {
    try {
      sweepCommittedResults('startup')
    } catch (error) {
      log('WARNING', `Usenet prefetch after startup could not start: ${errorMessage(error)}`)
    }
  }, STARTUP_SWEEP_DELAY_MS).unref()
}

export function usenetParts(): UsenetParts {
  return inUse().parts
}

export function createUsenetRuntime(options: UsenetRuntimeOptions = {}): UsenetRuntime {
  current?.discard()
  current = new Runtime(options)
  return current
}
