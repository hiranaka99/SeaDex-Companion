// SeaDex withholds a private torrent's info hash but lists its files with exact sizes. A candidate is accepted only
// when its .torrent holds exactly those files; indexer titles and sizes only choose which candidates are fetched.

import type { Config, PrivateSource } from './types.js'
import type { UsenetFailureCode } from '../shared/usenet-contracts.js'
import { errorMessage } from '../shared/errors.js'
import { trackerKey } from '../shared/send-routes.js'
import { log } from './logging.js'
import {
  ProwlarrError,
  prowlarrDownload,
  prowlarrFingerprint,
  prowlarrIndexers,
  privateSearchSettings,
  searchProwlarr,
  trackerIndexers,
  type ProwlarrRelease,
  type ProwlarrSettings,
} from './prowlarr.js'
import { parseTorrentFile, TORRENT_FILE_MAX_BYTES } from './torrent-file.js'
import { sameFiles, type SourceFile } from './source-files.js'
import { searchTitles } from './search-titles.js'
import { usenetParts } from './usenet-runtime.js'

export interface PrivateSearchContext {
  titles: string[]
  releaseGroup: string
  tracker: string
}

export function searchContext(
  result: Parameters<typeof searchTitles>[0],
  release: { releaseGroup: string; tracker: string },
): PrivateSearchContext {
  return { titles: searchTitles(result), releaseGroup: release.releaseGroup, tracker: release.tracker }
}

type Failure = { kind: 'failed'; code: UsenetFailureCode; message: string }
type Unconfigured = { kind: 'unconfigured'; reason: string }
type NoMatch = { kind: 'no_match'; reason: string }

export interface PrivateTorrentMatch {
  kind: 'match'
  hash: string
  torrent: Uint8Array
  indexer: string
  title: string
}
export type PrivateTorrentLookup = PrivateTorrentMatch | NoMatch | Failure | Unconfigured

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const TTL = { match: HOUR, no_match: 30 * MINUTE, failed: MINUTE, unconfigured: 5 * MINUTE }
const SWEEP_MIN_MS = 1000
/** Each candidate fetched through Prowlarr counts as a grab on its indexer. */
const CANDIDATE_LIMIT = 3
const TITLE_LIMIT = 4
const SEARCH_CONCURRENCY = 4

interface Entry {
  at: number
  ttl: number
  value: PrivateTorrentLookup
}

export class PrivateTorrentCache {
  readonly torrents = new Map<string, Entry>()
  readonly inFlight = new Map<string, Promise<PrivateTorrentLookup>>()
  readonly now: () => number
  readonly fetch: typeof fetch
  private epoch = 0
  private running = 0
  private readonly waiting: (() => void)[] = []
  private sweep: NodeJS.Timeout | undefined

  constructor(options: { now: () => number; fetch: typeof fetch }) {
    this.now = options.now
    this.fetch = options.fetch
  }

  invalidate(): void {
    this.epoch++
    this.torrents.clear()
    this.inFlight.clear()
    clearTimeout(this.sweep)
    this.sweep = undefined
  }

  stamp(): () => boolean {
    const at = this.epoch
    return () => at === this.epoch
  }

  keep(key: string, value: PrivateTorrentLookup): void {
    this.torrents.set(key, { at: this.now(), ttl: TTL[value.kind], value })
    this.forgetExpired()
  }

  private forgetExpired(): void {
    clearTimeout(this.sweep)
    const at = this.now()
    let next = Infinity
    for (const [key, entry] of this.torrents) {
      const left = entry.at + entry.ttl - at
      if (left <= 0) this.torrents.delete(key)
      else next = Math.min(next, left)
    }
    this.sweep = Number.isFinite(next)
      ? setTimeout(() => this.forgetExpired(), Math.max(next, SWEEP_MIN_MS)).unref()
      : undefined
  }

  async limited<T>(work: () => Promise<T>): Promise<T> {
    while (this.running >= SEARCH_CONCURRENCY) await new Promise<void>(resolve => this.waiting.push(resolve))
    this.running++
    try {
      return await work()
    } finally {
      this.running--
      this.waiting.shift()?.()
    }
  }
}

const lookupKey = (settings: ProwlarrSettings, source: PrivateSource, tracker: string) =>
  [prowlarrFingerprint(settings), source.id, trackerKey(tracker), source.page ?? ''].join('\u0000')

function failed(error: unknown): Failure {
  if (error instanceof ProwlarrError) return { kind: 'failed', code: error.code, message: error.message }
  return { kind: 'failed', code: 'network', message: errorMessage(error).slice(0, 200) }
}

const totalBytes = (files: SourceFile[]) => files.reduce((sum, file) => sum + file.length, 0)
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

async function searchAll(
  settings: ProwlarrSettings,
  queries: string[],
  indexerIds: number[],
  wanted: ((release: ProwlarrRelease) => boolean) | null,
  fetchImpl: typeof fetch,
): Promise<ProwlarrRelease[]> {
  const seen = new Map<string, ProwlarrRelease>()
  const merge = (releases: ProwlarrRelease[]) => {
    for (const release of releases) seen.set(`${release.indexer_id}\u0000${release.guid}`, release)
  }
  const distinct = [...new Set(queries.filter(Boolean))]
  if (!wanted) {
    const answers = await Promise.all(distinct.map(query => searchProwlarr(settings, query, indexerIds, fetchImpl)))
    for (const releases of answers) merge(releases)
    return [...seen.values()]
  }
  for (const query of distinct) {
    const releases = await searchProwlarr(settings, query, indexerIds, fetchImpl)
    merge(releases)
    if (releases.some(wanted)) break
  }
  return [...seen.values()]
}

export function trackerTorrentId(page: string | undefined): string | null {
  return page?.match(/[?&]torrentid=(\d+)/i)?.[1] ?? page?.match(/\/torrents?\/(\d+)(?:[/?#]|$)/i)?.[1] ?? null
}

function linksToTorrent(id: string): (release: ProwlarrRelease) => boolean {
  const pattern = new RegExp(`(?:torrentid(?:=|%3d)|/torrents?/)${id}(?!\\d)`, 'i')
  return release => release.links.some(link => pattern.test(link))
}

async function findTorrent(
  settings: ProwlarrSettings,
  source: PrivateSource,
  context: PrivateSearchContext,
  fetchImpl: typeof fetch,
): Promise<PrivateTorrentLookup> {
  const tracker = context.tracker || 'the tracker'
  const indexers = trackerIndexers(await prowlarrIndexers(settings), context.tracker)
  if (!indexers.length) return { kind: 'unconfigured', reason: `Prowlarr has no ${tracker} indexer.` }
  const torrentId = trackerTorrentId(source.page)
  const named = torrentId ? linksToTorrent(torrentId) : () => false
  const expected = totalBytes(source.files)
  const sameSize = (release: ProwlarrRelease) =>
    release.size !== null && Math.abs(release.size - expected) <= Math.max(1024, expected * 0.0005)
  const plausible = (release: ProwlarrRelease) =>
    release.protocol === 'torrent' && (named(release) || sameSize(release))
  const results = await searchAll(
    settings,
    context.titles.slice(0, TITLE_LIMIT),
    indexers.map(indexer => indexer.id),
    torrentId ? named : null,
    fetchImpl,
  )
  const candidates = results
    .filter(plausible)
    .sort((left, right) => Number(named(right)) - Number(named(left)))
    .slice(0, CANDIDATE_LIMIT)
  for (const candidate of candidates) {
    let bytes: Uint8Array
    let parsed: ReturnType<typeof parseTorrentFile>
    try {
      bytes = await prowlarrDownload(settings, candidate, TORRENT_FILE_MAX_BYTES, fetchImpl)
      parsed = parseTorrentFile(bytes)
    } catch (error) {
      if (error instanceof ProwlarrError && error.code !== 'invalid_response') throw error
      continue
    }
    if (sameFiles(parsed.files, source.files))
      return {
        kind: 'match',
        hash: parsed.info_hash,
        torrent: bytes,
        indexer: candidate.indexer,
        title: candidate.title,
      }
  }
  return {
    kind: 'no_match',
    reason: candidates.length
      ? `Prowlarr found ${plural(candidates.length, `possible ${tracker} torrent`)}, but none holds exactly the files SeaDex lists.`
      : `Prowlarr found no ${tracker} torrent of this release's size.`,
  }
}

export async function resolvePrivateTorrent(
  config: Config,
  source: PrivateSource,
  context: PrivateSearchContext,
  refresh = false,
): Promise<PrivateTorrentLookup> {
  const settings = privateSearchSettings(config)
  if (!settings) return { kind: 'unconfigured', reason: 'Prowlarr is not set up.' }
  const key = lookupKey(settings, source, context.tracker)
  const current = usenetParts().privateSources
  if (!refresh) {
    const hit = current.torrents.get(key)
    if (hit && current.now() - hit.at < hit.ttl) return hit.value
  }
  const shared = current.inFlight.get(key)
  if (shared) return shared
  const valid = current.stamp()
  const promise = current
    .limited(() => findTorrent(settings, source, context, current.fetch))
    .catch((error: unknown): PrivateTorrentLookup => failed(error))
    .then(value => {
      if (valid()) {
        if (value.kind === 'failed') log('WARNING', `Prowlarr torrent lookup failed: ${value.message}`)
        current.keep(key, value)
      }
      return value
    })
    .finally(() => {
      if (current.inFlight.get(key) === promise) current.inFlight.delete(key)
    })
  current.inFlight.set(key, promise)
  return promise
}
