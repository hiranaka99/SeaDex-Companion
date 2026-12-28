import { createHash } from 'node:crypto'
import { INFO_HASH_PATTERN } from '../shared/ids.js'
import { isRecord } from '../shared/guards.js'
import { join } from 'node:path'
import { DATA_DIR } from './paths.js'
import { log } from './logging.js'
import { DelayedFile, readJson, removeLeftoverFile } from './persistence.js'
import { safeText } from './indexer-http.js'
import type { ProviderLookup, ProviderSettings } from './usenet-provider-types.js'
import { isUsenetProvider, USENET_PROVIDERS } from './usenet-providers.js'
import type { UsenetProvider } from '../shared/usenet-contracts.js'

export const USENET_CACHE_FILE = join(DATA_DIR, 'usenet_cache.json')
export const USENET_CACHE_LIMIT = 20_000
const EVICTION_BATCH = 512
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
type Observation = Exclude<ProviderLookup, { kind: 'failed' }>
type Failure = Extract<ProviderLookup, { kind: 'failed' }>

export interface UsenetCacheRecord {
  provider: UsenetProvider
  fingerprint: string
  hash: string
  checkedAt: number
  lastAttemptAt: number
  retryAt: number
  lookup?: Observation
  failure?: Failure
  negativeStreak?: number
  removed?: { entry_id: string; at: number }
}

export function providerFingerprint(provider: UsenetProvider, settings: ProviderSettings): string {
  return createHash('sha256')
    .update(JSON.stringify([provider, settings.baseUrl.replace(/\/+$/, ''), settings.apiKey || '']))
    .digest('hex')
}

export function usenetCacheKey(provider: UsenetProvider, fingerprint: string, hash: string): string {
  return `${provider}:${fingerprint}:${hash}`
}

function safeMetadata(value: string, secret: string): string {
  const result = value.replace(/https?:\/\/[^\s<>"']+/gi, '[URL omitted]')
  return safeText(secret ? result.split(secret).join('[credential omitted]') : result, 4096)
}

/** `secret` is the API key, which a provider may echo in any text. */
function observation(value: unknown, provider: UsenetProvider, secret = ''): Observation | undefined {
  if (!isRecord(value)) return undefined
  // 3.7.0 and earlier stored a deleted entry as a kind of its own.
  if (value.kind === 'no_match' || value.kind === 'deleted') return { kind: 'no_match' }
  if (value.kind === 'processing') return { kind: 'processing' }
  const source = value.match
  if (value.kind !== 'match' || !isRecord(source) || typeof source.files_complete !== 'boolean') return undefined
  const holdsSecret = (text: string) => secret !== '' && text.includes(secret)
  const entryId = source.entry_id
  if (typeof entryId !== 'string' || !USENET_PROVIDERS[provider].entryPattern.test(entryId) || holdsSecret(entryId))
    return undefined
  const title = typeof source.title === 'string' ? safeMetadata(source.title, secret) : undefined
  const number = (input: unknown): input is number =>
    typeof input === 'number' && Number.isSafeInteger(input) && input >= 0
  const files =
    Array.isArray(source.files) &&
    source.files.every(file => {
      if (!isRecord(file) || typeof file.name !== 'string' || file.name.length === 0 || !number(file.size)) return false
      return !/https?:\/\//i.test(file.name) && !holdsSecret(file.name)
    })
      ? source.files.map(file => ({ name: file.name as string, size: file.size as number }))
      : undefined
  const complete =
    source.files_complete && files !== undefined && files.length > 0 && source.file_count === files.length
  return {
    kind: 'match',
    match: {
      entry_id: entryId,
      ...(title ? { title } : {}),
      ...(number(source.total_bytes) ? { total_bytes: source.total_bytes } : {}),
      ...(number(source.file_count) ? { file_count: source.file_count } : {}),
      ...(complete ? { files } : {}),
      files_complete: complete,
    },
  }
}

function storedRecord(value: unknown): UsenetCacheRecord | undefined {
  if (
    !isRecord(value) ||
    !isUsenetProvider(value.provider) ||
    typeof value.fingerprint !== 'string' ||
    !FINGERPRINT_PATTERN.test(value.fingerprint) ||
    typeof value.hash !== 'string' ||
    !INFO_HASH_PATTERN.test(value.hash) ||
    ![value.checkedAt, value.lastAttemptAt].every(
      time => typeof time === 'number' && Number.isSafeInteger(time) && time >= 0,
    )
  )
    return undefined
  const lookup = observation(value.lookup, value.provider)
  if (!lookup || !value.checkedAt) return undefined
  const streak =
    typeof value.negativeStreak === 'number' && Number.isSafeInteger(value.negativeStreak) && value.negativeStreak > 0
      ? value.negativeStreak
      : undefined
  return {
    provider: value.provider,
    fingerprint: value.fingerprint,
    hash: value.hash,
    checkedAt: value.checkedAt as number,
    lastAttemptAt: value.lastAttemptAt as number,
    retryAt: 0,
    lookup,
    ...(streak ? { negativeStreak: streak } : {}),
  }
}

export class PersistentUsenetCache {
  private records = new Map<string, UsenetCacheRecord>()
  private loaded = false
  private readonly saves: DelayedFile

  constructor(private readonly file = USENET_CACHE_FILE) {
    this.saves = new DelayedFile(file, 'Usenet cache', () => this.snapshot())
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    // Written by 3.7.0 and earlier. A crash loses at most lookups that are simply asked again.
    const base = this.file.replace(/\.json$/, '')
    for (const leftover of [`${base}.journal.jsonl`, `${base}.journal.absorbed.jsonl`, `${this.file}.compact.tmp`])
      removeLeftoverFile(leftover)
    const stored = readJson<unknown>(this.file, undefined, 'Usenet cache could not be restored')
    if (stored === undefined) return
    if (!isRecord(stored) || stored.version !== 1 || !Array.isArray(stored.records)) {
      log('WARNING', 'Usenet cache could not be restored (invalid schema)')
      return
    }
    for (const value of stored.records) {
      // 3.7.0 and earlier also stored lookups that only ever failed.
      if (isRecord(value) && !value.lookup && value.failure) continue
      const record = storedRecord(value)
      if (record) this.records.set(usenetCacheKey(record.provider, record.fingerprint, record.hash), record)
      else log('WARNING', 'Usenet cache ignored an invalid record')
    }
    this.bound()
  }

  get(key: string): UsenetCacheRecord | undefined {
    this.load()
    return this.records.get(key)
  }

  set(record: UsenetCacheRecord, settings: ProviderSettings): void {
    this.load()
    const { lookup, ...rest } = record
    this.records.set(usenetCacheKey(record.provider, record.fingerprint, record.hash), {
      ...rest,
      ...(lookup ? { lookup: observation(lookup, record.provider, settings.apiKey) } : {}),
    })
    this.bound()
    this.saves.changed()
  }

  retainCompatible(fingerprints: Record<UsenetProvider, string>): void {
    this.prune(record => record.fingerprint === fingerprints[record.provider])
  }

  retryFailures(provider: UsenetProvider): void {
    this.load()
    for (const [key, record] of this.records)
      if (record.provider === provider && record.failure) this.records.set(key, { ...record, retryAt: 0 })
  }

  retainHashes(hashes: ReadonlySet<string>): number {
    return this.prune(record => hashes.has(record.hash))
  }

  private prune(keep: (record: UsenetCacheRecord) => boolean): number {
    this.load()
    let removed = 0
    for (const [key, record] of this.records) {
      if (keep(record)) continue
      this.records.delete(key)
      removed++
    }
    if (removed) this.saves.changed()
    return removed
  }

  private bound(): void {
    const excess = this.records.size - USENET_CACHE_LIMIT
    if (excess <= 0) return
    const oldestFirst = [...this.records].sort((left, right) => left[1].lastAttemptAt - right[1].lastAttemptAt)
    for (const [key] of oldestFirst.slice(0, excess + EVICTION_BATCH)) this.records.delete(key)
  }

  private snapshot(): unknown {
    const observed = [...this.records.values()].filter(record => record.lookup)
    return {
      version: 1,
      records: observed.map(record => ({ ...record, retryAt: 0, failure: undefined, removed: undefined })),
    }
  }

  flush(): boolean {
    return this.saves.flush()
  }

  reset(): void {
    this.saves.cancel()
    this.records.clear()
    this.loaded = true
  }
}
