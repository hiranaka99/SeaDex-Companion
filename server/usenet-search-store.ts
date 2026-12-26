// A download reference is sensitive: the file is written with mode 0600, only allow-listed fields are stored, and no
// log line here carries a link, a title or a key.

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gunzipSync, gzip } from 'node:zlib'
import { errorMessage } from '../shared/errors.js'
import { isRecord } from '../shared/guards.js'
import { FILES_SOURCE_PATTERN, INFO_HASH_PATTERN } from '../shared/ids.js'
import type { UsenetFailureCode, UsenetProof } from '../shared/usenet-contracts.js'
import { log } from './logging.js'
import { NZB_STORE_DIR, USENET_SEARCH_FILE } from './paths.js'
import { DelayedFile, readJson, removeLeftoverFile } from './persistence.js'
import { CREDENTIAL_PARAMS, safeText } from './indexer-http.js'
import { NZB_MAX_BYTES } from './usenet-provider-types.js'

export interface SearchedIndexer {
  id: number
  name: string
  answered: boolean
  at: number
  retry_at?: number
  absences?: number
  skipped?: boolean
}

export interface StoredCheck {
  at: number
  proof: UsenetProof
  files_matched: number
  names_matched: number
  files_expected: number
  sizes_known: boolean
  nzb_sha256?: string
  grader?: number
  unavailable?: { code: UsenetFailureCode; retry_at: number }
}

export interface StoredCandidate {
  entry_id: string
  indexer_id: number
  indexer: string
  title: string
  size: number | null
  files?: number
  posted_at?: number
  info_url?: string
  download: { link: string; file: string }
  check?: StoredCheck
  rejected?: { at: number; reason: 'import_mismatch' }
}

export interface SearchRecord {
  source_id: string
  fingerprint: string
  searched_at: number
  last_attempt_at: number
  retry_at: number
  negative_streak?: number
  indexers: SearchedIndexer[]
  candidates: StoredCandidate[]
}

export type Peeked<T> = T extends object ? { readonly [K in keyof T]: Peeked<T[K]> } : T

export type PeekedRecord = Peeked<SearchRecord>
export type PeekedCandidate = Peeked<StoredCandidate>
export type PeekedIndexer = Peeked<SearchedIndexer>

export interface IndexerUsage {
  searches: number
  fetches: number
}

export interface UsenetSearchStoreOptions {
  nzbBudgetBytes?: number
  now?: () => number
}

export const NZB_STORE_BUDGET_BYTES = 512 * 1024 * 1024

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)
const NZB_GZIP_LEVEL = 1

export const nzbSha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const NZB_PENDING_MS = 10 * 60_000
const CANDIDATE_LIMIT = 200
const INDEXER_LIMIT = 200
const TITLE_LIMIT = 500
const NAME_LIMIT = 120
const LINK_LIMIT = 8192
const FILE_NAME_LIMIT = 1024
const URL_LIMIT = 2048

const FINGERPRINT_PATTERN = /^[0-9a-f]{24}$/
const ENTRY_PATTERN = /^\d+-[0-9a-f]{20}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const NZB_FILE_PATTERN = /^([0-9a-f]{64})\.nzb\.gz(\.tmp)?$/
/** A whole download address in place of its `link` parameter would carry the Prowlarr key. */
const KEY_PARAMETER = /api_?key=/i

const PROOFS: Record<UsenetProof, true> = {
  exact: true,
  near_exact: true,
  probable: true,
  size_only: true,
  unverified: true,
}
const FAILURE_CODES: Record<UsenetFailureCode, true> = {
  network: true,
  timeout: true,
  invalid_response: true,
  unauthorized: true,
  rate_limited: true,
  server: true,
  invalid_config: true,
}

interface Dropped {
  records: number
  entries: number
}

interface UsageSeries {
  fingerprint: string
  indexer_id: number
  hours: Map<number, IndexerUsage>
}

const whole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const recordKey = (fingerprint: string, sourceId: string) => `${fingerprint}\u0000${sourceId}`
const usageKey = (fingerprint: string, indexerId: number) => `${fingerprint}\u0000${indexerId}`

const usageExpiry = (hour: number) => (hour + 1) * HOUR + DAY
const usageCounted = (hour: number, now: number) => hour * HOUR <= now && now < usageExpiry(hour)

function storedInfoUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > URL_LIMIT) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return undefined
  if ([...url.searchParams.keys()].some(name => CREDENTIAL_PARAMS.test(name))) return undefined
  return url.href.length <= URL_LIMIT ? url.href : undefined
}

function storedCheck(value: unknown): StoredCheck | undefined {
  if (
    !isRecord(value) ||
    !whole(value.at) ||
    typeof value.proof !== 'string' ||
    !Object.hasOwn(PROOFS, value.proof) ||
    !whole(value.files_matched) ||
    !whole(value.names_matched) ||
    !whole(value.files_expected) ||
    typeof value.sizes_known !== 'boolean'
  )
    return undefined
  // An optional part that is present must be usable: guessing here could spend a fetch or send an NZB.
  const sha256 = value.nzb_sha256
  if (sha256 !== undefined && (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256))) return undefined
  const grader = whole(value.grader) && value.grader >= 1 ? value.grader : undefined
  let unavailable: StoredCheck['unavailable']
  if (value.unavailable !== undefined) {
    const failure = value.unavailable
    if (
      !isRecord(failure) ||
      typeof failure.code !== 'string' ||
      !Object.hasOwn(FAILURE_CODES, failure.code) ||
      !whole(failure.retry_at)
    )
      return undefined
    unavailable = { code: failure.code as UsenetFailureCode, retry_at: failure.retry_at }
  }
  return {
    at: value.at,
    proof: value.proof as UsenetProof,
    files_matched: value.files_matched,
    names_matched: value.names_matched,
    files_expected: value.files_expected,
    sizes_known: value.sizes_known,
    ...(sha256 ? { nzb_sha256: sha256 } : {}),
    ...(grader ? { grader } : {}),
    ...(unavailable ? { unavailable } : {}),
  }
}

function storedCandidate(value: unknown): StoredCandidate | undefined {
  if (
    !isRecord(value) ||
    !whole(value.indexer_id) ||
    typeof value.entry_id !== 'string' ||
    !ENTRY_PATTERN.test(value.entry_id) ||
    !value.entry_id.startsWith(`${value.indexer_id}-`) ||
    typeof value.indexer !== 'string' ||
    typeof value.title !== 'string' ||
    !(value.size === null || whole(value.size))
  )
    return undefined
  const download = value.download
  if (
    !isRecord(download) ||
    typeof download.link !== 'string' ||
    typeof download.file !== 'string' ||
    !download.link ||
    download.link.length > LINK_LIMIT ||
    download.file.length > FILE_NAME_LIMIT ||
    KEY_PARAMETER.test(download.link) ||
    KEY_PARAMETER.test(download.file)
  )
    return undefined
  const check = value.check === undefined ? undefined : storedCheck(value.check)
  if (value.check !== undefined && !check) return undefined
  let rejected: StoredCandidate['rejected']
  if (value.rejected !== undefined) {
    const rejection = value.rejected
    if (!isRecord(rejection) || !whole(rejection.at) || rejection.reason !== 'import_mismatch') return undefined
    rejected = { at: rejection.at, reason: 'import_mismatch' }
  }
  const infoUrl = storedInfoUrl(value.info_url)
  return {
    entry_id: value.entry_id,
    indexer_id: value.indexer_id,
    indexer: safeText(value.indexer, NAME_LIMIT),
    title: safeText(value.title, TITLE_LIMIT),
    size: value.size,
    ...(whole(value.files) ? { files: value.files } : {}),
    ...(whole(value.posted_at) ? { posted_at: value.posted_at } : {}),
    ...(infoUrl ? { info_url: infoUrl } : {}),
    download: { link: download.link, file: download.file },
    ...(check ? { check } : {}),
    ...(rejected ? { rejected } : {}),
  }
}

function storedIndexer(value: unknown): SearchedIndexer | undefined {
  if (
    !isRecord(value) ||
    !whole(value.id) ||
    typeof value.name !== 'string' ||
    typeof value.answered !== 'boolean' ||
    !whole(value.at)
  )
    return undefined
  return {
    id: value.id,
    name: safeText(value.name, NAME_LIMIT),
    answered: value.answered,
    at: value.at,
    ...(whole(value.retry_at) ? { retry_at: value.retry_at } : {}),
    ...(whole(value.absences) ? { absences: value.absences } : {}),
    ...(value.skipped === true ? { skipped: true } : {}),
  }
}

function storedRecord(value: unknown, dropped: Dropped): SearchRecord | undefined {
  if (
    !isRecord(value) ||
    typeof value.source_id !== 'string' ||
    !(INFO_HASH_PATTERN.test(value.source_id) || FILES_SOURCE_PATTERN.test(value.source_id)) ||
    typeof value.fingerprint !== 'string' ||
    !FINGERPRINT_PATTERN.test(value.fingerprint) ||
    !whole(value.searched_at) ||
    !whole(value.last_attempt_at) ||
    !whole(value.retry_at) ||
    !Array.isArray(value.indexers) ||
    !Array.isArray(value.candidates)
  )
    return undefined
  const indexers = new Map<number, SearchedIndexer>()
  for (const entry of value.indexers) {
    const indexer = indexers.size < INDEXER_LIMIT ? storedIndexer(entry) : undefined
    if (!indexer || indexers.has(indexer.id)) dropped.entries++
    else indexers.set(indexer.id, indexer)
  }
  const candidates = new Map<string, StoredCandidate>()
  for (const entry of value.candidates) {
    const candidate = candidates.size < CANDIDATE_LIMIT ? storedCandidate(entry) : undefined
    if (!candidate || candidates.has(candidate.entry_id)) dropped.entries++
    else candidates.set(candidate.entry_id, candidate)
  }
  return {
    source_id: value.source_id,
    fingerprint: value.fingerprint,
    searched_at: value.searched_at,
    last_attempt_at: value.last_attempt_at,
    retry_at: value.retry_at,
    ...(whole(value.negative_streak) && value.negative_streak > 0 ? { negative_streak: value.negative_streak } : {}),
    indexers: [...indexers.values()],
    candidates: [...candidates.values()],
  }
}

const nzbReferences = (record: SearchRecord | undefined): string =>
  (record?.candidates ?? [])
    .flatMap(candidate => (candidate.check?.nzb_sha256 ? [candidate.check.nzb_sha256] : []))
    .sort()
    .join(',')

/**
 * Records handed in and out are copies. Change what `get` returned and `put` it back without awaiting in between, or
 * the write can undo a check another caller recorded. Durable writes are on disk before they return, so a fetch is
 * never spent twice after a crash.
 */
export class UsenetSearchStore {
  private readonly stored = new Map<string, SearchRecord>()
  private readonly counters = new Map<string, UsageSeries>()
  private nzbs?: Map<string, number | null>
  private readonly pending = new Map<string, number>()
  private readonly writing = new Map<string, Promise<string>>()
  private loaded = false
  private readonly saves: DelayedFile
  private readonly budget: number
  private readonly now: () => number

  constructor(
    private readonly file = USENET_SEARCH_FILE,
    private readonly nzbDir = NZB_STORE_DIR,
    options: UsenetSearchStoreOptions = {},
  ) {
    this.budget = options.nzbBudgetBytes ?? NZB_STORE_BUDGET_BYTES
    this.now = options.now ?? (() => Date.now())
    this.saves = new DelayedFile(file, 'Usenet search store', () => this.snapshot(this.now()))
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    const dropped: Dropped = { records: 0, entries: 0 }
    this.absorbJournal(this.loadSnapshot(dropped), dropped)
    removeLeftoverFile(`${this.file}.compact.tmp`)
    if (dropped.records || dropped.entries) {
      log(
        'WARNING',
        `Usenet search store ignored ${dropped.records} invalid records and ${dropped.entries} invalid entries`,
      )
      this.saves.changed()
    }
  }

  private loadSnapshot(dropped: Dropped): number {
    // No parser message is logged: it quotes the text around the error, which can be part of a link.
    const unreadable = Symbol('unreadable')
    const stored = readJson<unknown>(this.file, unreadable)
    if (stored === unreadable) {
      if (existsSync(this.file)) log('WARNING', 'Usenet search store could not be read, starting empty')
      return 0
    }
    if (!isRecord(stored) || stored.version !== 1 || !Array.isArray(stored.records)) {
      log('WARNING', 'Usenet search store could not be restored (invalid schema), starting empty')
      return 0
    }
    for (const value of stored.records) {
      const record = storedRecord(value, dropped)
      if (record) this.stored.set(recordKey(record.fingerprint, record.source_id), record)
      else dropped.records++
    }
    for (const value of Array.isArray(stored.usage) ? stored.usage : []) this.restoreUsage(value, dropped)
    return whole(stored.journal_seq) ? stored.journal_seq : 0
  }

  private restoreUsage(value: unknown, dropped: Dropped): void {
    if (
      !isRecord(value) ||
      typeof value.fingerprint !== 'string' ||
      !FINGERPRINT_PATTERN.test(value.fingerprint) ||
      !whole(value.indexer_id) ||
      !whole(value.hour) ||
      !whole(value.searches) ||
      !whole(value.fetches)
    ) {
      dropped.entries++
      return
    }
    const now = this.now()
    if (usageExpiry(value.hour) <= now || value.hour * HOUR > now + DAY) return
    const bucket = this.bucket(value.fingerprint, value.indexer_id, value.hour)
    bucket.searches += value.searches
    bucket.fetches += value.fetches
  }

  /** 3.7.0 and earlier kept checks and grab counts here until the next snapshot. */
  private absorbJournal(absorbed: number, dropped: Dropped): void {
    const journal = `${this.file.replace(/\.json$/, '')}.journal.jsonl`
    if (!existsSync(journal)) return
    let text = ''
    try {
      text = readFileSync(journal, 'utf8')
    } catch (error) {
      log('WARNING', `Usenet search store journal could not be read: ${errorMessage(error)}`)
    }
    for (const line of text.split('\n')) {
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        /* An empty line, or one torn by a killed process. */
      }
      if (!isRecord(entry) || !whole(entry.seq) || entry.seq <= absorbed) continue
      const record = storedRecord(entry.put, dropped)
      if (record) this.stored.set(recordKey(record.fingerprint, record.source_id), record)
      const { fetch } = entry
      if (isRecord(fetch) && whole(fetch.at))
        this.restoreUsage({ ...fetch, hour: Math.floor(fetch.at / HOUR), searches: 0, fetches: 1 }, dropped)
    }
    this.saves.changed()
    if (this.saves.flush()) removeLeftoverFile(journal)
  }

  get(fingerprint: string, sourceId: string): SearchRecord | undefined {
    this.load()
    const record = this.stored.get(recordKey(fingerprint, sourceId))
    return record && structuredClone(record)
  }

  /** The caller only reads it: this is the stored record, not a copy. */
  peek(fingerprint: string, sourceId: string): PeekedRecord | undefined {
    this.load()
    return this.stored.get(recordKey(fingerprint, sourceId))
  }

  put(record: SearchRecord, options: { durable?: boolean } = {}): void {
    this.load()
    const dropped: Dropped = { records: 0, entries: 0 }
    const next = storedRecord(record, dropped)
    if (!next) throw new TypeError('Usenet search store was given an invalid record')
    if (dropped.entries) log('WARNING', `Usenet search store left ${dropped.entries} invalid entries out of a record`)
    const key = recordKey(next.fingerprint, next.source_id)
    const previous = this.stored.get(key)
    this.stored.set(key, next)
    this.saves.changed()
    if (options.durable) this.flush()
    if (nzbReferences(previous) !== nzbReferences(next)) this.pruneNzbs()
  }

  retainFingerprint(fingerprint: string | null): number {
    this.load()
    if (fingerprint === null) this.pending.clear()
    let removed = 0
    for (const [key, record] of this.stored) {
      if (record.fingerprint === fingerprint) continue
      this.stored.delete(key)
      removed++
    }
    let counters = 0
    for (const [key, series] of this.counters) {
      if (series.fingerprint === fingerprint) continue
      this.counters.delete(key)
      counters++
    }
    if (removed || counters) this.saves.changed()
    this.pruneNzbs()
    return removed
  }

  retainSources(keep: ReadonlySet<string>): number {
    this.load()
    let removed = 0
    for (const [key, record] of this.stored) {
      if (keep.has(record.source_id)) continue
      this.stored.delete(key)
      removed++
    }
    if (removed) this.saves.changed()
    this.pruneNzbs()
    return removed
  }

  private nzbPath(sha256: string): string {
    return join(this.nzbDir, `${sha256}.nzb.gz`)
  }

  private index(): Map<string, number | null> {
    if (this.nzbs) return this.nzbs
    const found = new Map<string, number | null>()
    let names: string[] = []
    try {
      if (existsSync(this.nzbDir)) names = readdirSync(this.nzbDir)
    } catch (error) {
      log('WARNING', `Usenet NZB store could not be listed: ${errorMessage(error)}`)
    }
    for (const name of names) {
      const match = NZB_FILE_PATTERN.exec(name)
      if (!match) continue
      const path = join(this.nzbDir, name)
      try {
        if (match[2]) {
          if (!this.writing.has(match[1])) rmSync(path, { force: true })
        } else found.set(match[1], null)
      } catch {
        /* The file is gone or cannot be touched; it is not counted. */
      }
    }
    this.nzbs = found
    return found
  }

  private removeNzb(sha256: string): boolean {
    try {
      rmSync(this.nzbPath(sha256), { force: true })
    } catch (error) {
      log('WARNING', `Usenet NZB store could not remove a file: ${errorMessage(error)}`)
      return false
    }
    this.nzbs?.delete(sha256)
    this.pending.delete(sha256)
    return true
  }

  storeNzb(bytes: Uint8Array, sha256 = nzbSha256(bytes)): Promise<string> {
    if (!bytes.length || bytes.length > NZB_MAX_BYTES) {
      log('WARNING', 'Usenet NZB store refused an NZB of an unusable size')
      return Promise.resolve(sha256)
    }
    const inFlight = this.writing.get(sha256)
    if (inFlight) return inFlight
    // Listed before the temporary file exists, so the listing never takes it for an unfinished write.
    this.index()
    const write = this.writeNzb(bytes, sha256).finally(() => this.writing.delete(sha256))
    this.writing.set(sha256, write)
    return write
  }

  private async writeNzb(bytes: Uint8Array, sha256: string): Promise<string> {
    const path = this.nzbPath(sha256)
    const temporary = `${path}.tmp`
    try {
      const packed = await gzipAsync(bytes, { level: NZB_GZIP_LEVEL })
      await mkdir(this.nzbDir, { recursive: true, mode: 0o700 })
      await writeFile(temporary, packed, { mode: 0o600 })
      await chmod(temporary, 0o600)
      await rename(temporary, path)
      this.nzbs?.set(sha256, packed.length)
      this.pending.set(sha256, this.now())
    } catch (error) {
      log('ERROR', `Usenet NZB store could not save a file: ${errorMessage(error)}`)
      await rm(temporary, { force: true }).catch(() => {
        /* Nothing was written. */
      })
    }
    return sha256
  }

  async readForSend(sha256: string): Promise<Uint8Array | null> {
    if (!SHA256_PATTERN.test(sha256)) return null
    let packed: Buffer
    try {
      packed = await readFile(this.nzbPath(sha256))
    } catch {
      return null
    }
    try {
      const bytes = await gunzipAsync(packed, { maxOutputLength: NZB_MAX_BYTES })
      if (nzbSha256(bytes) === sha256) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    } catch {
      /* Recheck the file below before removing it. */
    }
    // A concurrent write may have replaced the corrupt file during the read.
    return this.readNzb(sha256)
  }

  readNzb(sha256: string): Uint8Array | null {
    if (!SHA256_PATTERN.test(sha256)) return null
    let packed: Buffer
    try {
      packed = readFileSync(this.nzbPath(sha256))
    } catch {
      return null
    }
    try {
      const bytes = gunzipSync(packed, { maxOutputLength: NZB_MAX_BYTES })
      if (nzbSha256(bytes) === sha256) return new Uint8Array(bytes)
    } catch {
      /* Not gzip, or larger than any NZB: handled as a failed check below. */
    }
    log('WARNING', 'Usenet NZB store removed a stored NZB that failed its integrity check')
    this.removeNzb(sha256)
    return null
  }

  pruneNzbs(now = this.now()): number {
    this.load()
    const sizes = this.index()
    if (!sizes.size) return 0
    const checkedAt = new Map<string, number>()
    for (const record of this.stored.values())
      for (const { check } of record.candidates)
        if (check?.nzb_sha256) checkedAt.set(check.nzb_sha256, Math.max(checkedAt.get(check.nzb_sha256) ?? 0, check.at))
    let removed = 0
    let total = 0
    const kept: { sha256: string; size: number; at: number }[] = []
    for (const [sha256, knownSize] of sizes) {
      const checked = checkedAt.get(sha256)
      if (checked !== undefined) this.pending.delete(sha256)
      const pending = this.pending.get(sha256)
      const at = checked ?? (pending !== undefined && now - pending < NZB_PENDING_MS ? pending : undefined)
      if (at === undefined && this.removeNzb(sha256)) {
        removed++
        continue
      }
      let size = knownSize
      if (size === null) {
        try {
          size = statSync(this.nzbPath(sha256)).size
          sizes.set(sha256, size)
        } catch {
          sizes.delete(sha256)
          continue
        }
      }
      if (at !== undefined) kept.push({ sha256, size, at })
      total += size
    }
    if (total <= this.budget) return removed
    kept.sort((left, right) => left.at - right.at || left.sha256.localeCompare(right.sha256))
    for (const entry of kept) {
      if (total <= this.budget) break
      if (!this.removeNzb(entry.sha256)) continue
      total -= entry.size
      removed++
    }
    return removed
  }

  private bucket(fingerprint: string, indexerId: number, hour: number): IndexerUsage {
    const key = usageKey(fingerprint, indexerId)
    let series = this.counters.get(key)
    if (!series) {
      series = { fingerprint, indexer_id: indexerId, hours: new Map() }
      this.counters.set(key, series)
    }
    let bucket = series.hours.get(hour)
    if (!bucket) {
      bucket = { searches: 0, fetches: 0 }
      series.hours.set(hour, bucket)
    }
    return bucket
  }

  private count(kind: keyof IndexerUsage, fingerprint: string, indexerId: number, now: number): void {
    if (!FINGERPRINT_PATTERN.test(fingerprint) || !whole(indexerId) || !whole(now))
      throw new TypeError('Usenet search store was given an invalid indexer to count')
    this.load()
    const hours = this.counters.get(usageKey(fingerprint, indexerId))?.hours
    for (const hour of hours?.keys() ?? []) if (usageExpiry(hour) <= now) hours?.delete(hour)
    this.bucket(fingerprint, indexerId, Math.floor(now / HOUR))[kind]++
    this.saves.changed()
  }

  countSearch(fingerprint: string, indexerId: number, now = this.now()): void {
    this.count('searches', fingerprint, indexerId, now)
  }

  countFetch(fingerprint: string, indexerId: number, now = this.now()): void {
    this.count('fetches', fingerprint, indexerId, now)
    this.flush()
  }

  usage(fingerprint: string, indexerId: number, now = this.now()): IndexerUsage {
    this.load()
    const total: IndexerUsage = { searches: 0, fetches: 0 }
    for (const [hour, bucket] of this.counters.get(usageKey(fingerprint, indexerId))?.hours ?? []) {
      if (!usageCounted(hour, now)) continue
      total.searches += bucket.searches
      total.fetches += bucket.fetches
    }
    return total
  }

  nextFetchAt(fingerprint: string, indexerId: number, limit: number, now = this.now()): number {
    if (!(limit > 0)) return now
    this.load()
    const hours = [...(this.counters.get(usageKey(fingerprint, indexerId))?.hours ?? [])]
      .filter(([hour]) => usageCounted(hour, now))
      .sort((left, right) => left[0] - right[0])
    let used = hours.reduce((sum, [, bucket]) => sum + bucket.fetches, 0)
    for (const [hour, bucket] of hours) {
      if (used < limit) break
      used -= bucket.fetches
      if (used < limit) return usageExpiry(hour)
    }
    return now
  }

  private snapshot(now: number): unknown {
    const usage: { fingerprint: string; indexer_id: number; hour: number; searches: number; fetches: number }[] = []
    for (const [key, series] of this.counters) {
      for (const hour of series.hours.keys()) if (usageExpiry(hour) <= now) series.hours.delete(hour)
      if (!series.hours.size) this.counters.delete(key)
      for (const [hour, bucket] of series.hours)
        usage.push({ fingerprint: series.fingerprint, indexer_id: series.indexer_id, hour, ...bucket })
    }
    return {
      version: 1,
      records: [...this.stored.values()],
      usage,
    }
  }

  flush(): boolean {
    return this.saves.flush()
  }

  reset(): void {
    this.saves.cancel()
    this.stored.clear()
    this.counters.clear()
    this.pending.clear()
    this.nzbs = undefined
    this.loaded = true
  }
}
