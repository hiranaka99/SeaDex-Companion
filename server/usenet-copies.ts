import type { Config, ResultItem } from './types.js'
import { log } from './logging.js'
import { releaseForbidden, torrentHashes } from '../shared/download-plan.js'
import { releaseIdentity } from '../shared/releases.js'
import type { DownloadSelectionRef, NzbChoice } from '../shared/download-contracts.js'
import { rowKey } from '../shared/ids.js'
import type { PrivateSource, Release } from '../shared/contracts.js'
import {
  searchExpired,
  type UsenetAvailabilityResult,
  type UsenetHashAvailability,
  type UsenetUnitState,
} from '../shared/usenet-contracts.js'
import { knownProwlarrIndexers, prowlarrSettings } from './prowlarr.js'
import { sendReadiness, sendRoutes } from '../shared/send-routes.js'
import { wholeRelease, wholeReleaseOf } from '../shared/split-season.js'
import { searchContext } from './private-sources.js'
import {
  aggregateHashStates,
  availabilityMetadata,
  FILE_NAME_LIMIT,
  isoTime,
  observeUsenetHash,
  resolveUsenetHash,
  UsenetSelectionError,
} from './usenet.js'
import {
  cancelSourceCheck,
  chosenSearchCandidate,
  regradeSource,
  resolveSource,
  searchSnapshot,
  type UsenetSourceOutcome,
} from './usenet-search.js'

/**
 * The Usenet copy resolver: where a Usenet copy of a release can come from, and what finding it may cost.
 *
 * A release with a torrent hash is looked up by hash on the hash indexers (AnimeTosho, AmeNZB). A hash every
 * enabled hash indexer answered "no NZB" for may have a copy found through Prowlarr instead, searched for by
 * the file list SeaDex gives (the Prowlarr fallback); a failed or still-processing lookup never qualifies. A
 * private-tracker release has no hash and is found through Prowlarr only, by its `files:<sha1>` sources.
 *
 * Callers name their intent and never combine these steps themselves. The intent decides what is waited for
 * and what may be spent; an NZB fetch counts as a grab on the indexer.
 *
 * | Intent          | Hash indexers       | Prowlarr searches                 | NZB fetches                          |
 * | --------------- | ------------------- | --------------------------------- | ------------------------------------ |
 * | `look`          | cache (1)           | never                             | never                                |
 * | `search`        | cache (1)           | always, started (2)               | up to 3 (3)                          |
 * | `check`         | cache (1)           | without a fresh record, started   | 1, while `not_checked`, `unverified` |
 * | `single_review` | awaited             | without a fresh record, awaited   | up to 3, while `unverified`          |
 * | `bulk_review`   | awaited             | never                             | never                                |
 * | `acceptance`    | awaited             | never                             | never                                |
 * | `sweep`         | awaited, background | `searchInBackground`, when stale  | never                                |
 *
 * (1) A missing or stale observation is refreshed in the background and never waited for.
 * (2) Started work is reported through later snapshots; the answer never waits for it.
 * (3) Also for a source already `no_match` or `lookup_failed`.
 *
 * A chosen NZB (`nzb`) is used for a source that knows it and has no proven copy of its own, and for one source only.
 * It is read as it was checked and costs nothing. Submission fetches an NZB again only when
 * its stored bytes were evicted (`searchNzbBytes`); that is not a lookup and does not pass through here.
 */
export type CopyIntent = 'look' | 'search' | 'check' | 'single_review' | 'bulk_review' | 'acceptance' | 'sweep'

type ProwlarrSpend =
  | { kind: 'none' }
  | { kind: 'read' }
  | { kind: 'start'; fetches: number; refresh?: true; onlyUnsettled?: true; cancellable?: true }
  | { kind: 'await'; fetches: number }

interface Budget {
  hashes: 'cached' | 'await' | 'await_background'
  prowlarr: ProwlarrSpend
  indexerList?: true
}

const BUDGETS: Record<CopyIntent, Budget> = {
  look: { hashes: 'cached', prowlarr: { kind: 'read' }, indexerList: true },
  search: { hashes: 'cached', prowlarr: { kind: 'start', fetches: 3, refresh: true }, indexerList: true },
  check: {
    hashes: 'cached',
    prowlarr: { kind: 'start', fetches: 1, onlyUnsettled: true, cancellable: true },
    indexerList: true,
  },
  single_review: { hashes: 'await', prowlarr: { kind: 'await', fetches: 3 } },
  bulk_review: { hashes: 'await', prowlarr: { kind: 'read' } },
  acceptance: { hashes: 'await', prowlarr: { kind: 'read' } },
  sweep: { hashes: 'await_background', prowlarr: { kind: 'none' } },
}

export interface CopyRequest {
  release: Release
  result: ResultItem | undefined
  intent: CopyIntent
  only?: readonly string[]
  nzb?: NzbChoice
  sentNzbs?: readonly string[]
  refresh?: boolean
}

export type NzbProblem = 'unknown' | 'repeated' | { uploadWithout: number }

export interface UsenetCopies {
  by: 'hash' | 'file_list'
  hashes: UsenetHashAvailability[]
  aggregate: UsenetUnitState
  prowlarr?: 'found' | 'searchable'
  fileListSources: PrivateSource[]
  nzbProblem?: NzbProblem
}

export function prowlarrHasUsenet(config: Config): boolean | undefined {
  const settings = prowlarrSettings(config)
  if (!settings) return false
  return knownProwlarrIndexers(settings)?.some(indexer => indexer.protocol === 'usenet')
}

export interface SourceLookups {
  fileList: boolean
  fallback(): boolean
}

const fileListAllowed = (config: Config): boolean => sendRoutes(config).lookupBlocked.file_list === null

export function sourceLookups(config: Config): SourceLookups {
  let fallback: boolean | undefined
  return {
    fileList: fileListAllowed(config),
    fallback: () => (fallback ??= sendReadiness(config).prowlarr && prowlarrHasUsenet(config) !== false),
  }
}

function privateUsenetSources(
  release: Pick<Release, 'info_hashes' | 'private_sources'>,
  fileList: boolean,
): PrivateSource[] {
  if (torrentHashes(release).length || !fileList) return []
  return release.private_sources || []
}

function prowlarrFallbackSource(
  release: Pick<Release, 'torrent_files'>,
  hash: string,
  lookups: SourceLookups,
): PrivateSource | null {
  if (!lookups.fallback()) return null
  const files = (release.torrent_files || []).find(catalog => catalog.hash.toLowerCase() === hash)?.files
  if (!files?.length || !files.every(file => file.name && Number.isSafeInteger(file.length) && file.length >= 0))
    return null
  return { id: hash, files }
}

export function fileListSources(
  config: Config,
  release: Release,
  hashState: (hash: string) => UsenetUnitState | undefined,
  lookups: SourceLookups = sourceLookups(config),
): PrivateSource[] {
  const sources = privateUsenetSources(release, lookups.fileList)
  if (sources.length) return sources
  return torrentHashes(release).flatMap(hash =>
    hashState(hash) === 'no_match' ? (prowlarrFallbackSource(release, hash, lookups) ?? []) : [],
  )
}

export function usenetSourceIds(config: Config, release: Pick<Release, 'info_hashes' | 'private_sources'>): string[] {
  const hashes = torrentHashes(release)
  return hashes.length ? hashes : privateUsenetSources(release, fileListAllowed(config)).map(source => source.id)
}

interface CallState {
  refreshed: Set<string>
  started: Set<string>
  lookups: SourceLookups
}

function storedCopy(config: Config, sourceId: string): UsenetHashAvailability {
  const snapshot = searchSnapshot(config, sourceId)
  return {
    ...snapshot.availability,
    checked_at: isoTime(snapshot.checkedAt),
    stale: snapshot.stale,
    refreshing: snapshot.running,
  }
}

const noUsenetIndexer = (source: PrivateSource): UsenetHashAvailability => ({
  hash: source.id,
  state: 'not_configured',
  provider: 'prowlarr',
  error: 'Prowlarr has no Usenet indexer.',
  checked_at: '',
  stale: false,
  refreshing: false,
})

const nzbFor = (choice: NzbChoice, sourceId: string): string | undefined =>
  typeof choice === 'string' ? choice : choice[sourceId]

async function prowlarrCopy(
  config: Config,
  source: PrivateSource,
  request: CopyRequest,
  call: CallState,
): Promise<UsenetHashAvailability> {
  regradeSource(config, source)
  const choice = request.nzb && nzbFor(request.nzb, source.id)
  if (choice && searchSnapshot(config, source.id).availability.state !== 'available') {
    const chosen = chosenSearchCandidate(config, source.id, choice)
    if (chosen) return chosen
  }
  const spend = BUDGETS[request.intent].prowlarr
  if (spend.kind === 'await' && !request.nzb)
    return (
      await resolveSource(config, source, searchContext(request.result, request.release), { limit: spend.fetches })
    ).availability
  if (spend.kind === 'start' && !call.started.has(source.id)) {
    const copy = storedCopy(config, source.id)
    if (!spend.onlyUnsettled || copy.state === 'not_checked' || copy.state === 'unverified' || searchExpired(copy)) {
      call.started.add(source.id)
      const options = {
        limit: spend.fetches,
        ...(spend.refresh ? { refresh: true } : {}),
        ...(spend.cancellable ? { cancellable: true } : {}),
      }
      void resolveSource(config, source, searchContext(request.result, request.release), options).catch(
        (error: unknown) =>
          log('WARNING', `Prowlarr NZB search stopped: ${error instanceof Error ? error.name : 'unknown error'}`),
      )
    }
  }
  return storedCopy(config, source.id)
}

async function hashAnswers(
  config: Config,
  hashes: string[],
  request: CopyRequest,
  call: CallState,
): Promise<UsenetHashAvailability[]> {
  const refresh = request.refresh === true
  const mode = BUDGETS[request.intent].hashes
  if (mode === 'cached') return hashes.map(hash => observeUsenetHash(config, hash, refresh, call.refreshed))
  return Promise.all(hashes.map(hash => resolveUsenetHash(config, hash, refresh, mode === 'await_background')))
}

async function resolveCopies(config: Config, request: CopyRequest, call: CallState): Promise<UsenetCopies> {
  const copies = await sourceCopies(config, request, call)
  const nzbProblem = request.nzb && problemOf(config, request, request.nzb, copies)
  return nzbProblem ? { ...copies, nzbProblem } : copies
}

function problemOf(
  config: Config,
  { release, sentNzbs = [] }: CopyRequest,
  nzb: NzbChoice,
  { hashes, fileListSources: listed }: UsenetCopies,
): NzbProblem | undefined {
  const ids = usenetSourceIds(config, release)
  const known = (id: string) => {
    const entry = nzbFor(nzb, id)
    return Boolean(entry && chosenSearchCandidate(config, id, entry))
  }
  const without = hashes.filter(
    ({ hash, state }) =>
      state !== 'available' && state !== 'not_configured' && listed.some(source => source.id === hash),
  )
  if (!ids.some(known) || (typeof nzb !== 'string' && without.some(({ hash }) => nzbFor(nzb, hash)))) return 'unknown'
  const sending = hashes.flatMap(copy => (copy.state === 'available' && copy.entry_id) || [])
  if (new Set(sending).size < sending.length || sending.some(entry => sentNzbs.includes(entry))) return 'repeated'
  return ids.length > 1 && without.length ? { uploadWithout: ids.indexOf(without[0].hash) + 1 } : undefined
}

async function sourceCopies(config: Config, request: CopyRequest, call: CallState): Promise<UsenetCopies> {
  const { release } = request
  const wanted = (id: string) => !request.only || request.only.includes(id)
  const privateSources = privateUsenetSources(release, call.lookups.fileList)
  if (privateSources.length) {
    const sources = privateSources.filter(source => wanted(source.id))
    const noUsenet = BUDGETS[request.intent].indexerList && prowlarrHasUsenet(config) === false
    const hashes = await Promise.all(
      sources.map(source =>
        noUsenet ? Promise.resolve(noUsenetIndexer(source)) : prowlarrCopy(config, source, request, call),
      ),
    )
    return {
      by: 'file_list',
      hashes,
      aggregate: aggregateHashStates(hashes.map(hash => hash.state)),
      fileListSources: sources,
    }
  }
  const required = torrentHashes(release).filter(wanted)
  if (!required.length)
    return {
      by: 'hash',
      hashes: [{ hash: '', state: 'unsupported_hash', stale: false, refreshing: false }],
      aggregate: 'unsupported_hash',
      fileListSources: [],
    }
  const answers = await hashAnswers(config, required, request, call)
  const states = new Map(answers.map(answer => [answer.hash, answer.state]))
  const sources = fileListSources(config, release, hash => states.get(hash), call.lookups)
  if (!sources.length || BUDGETS[request.intent].prowlarr.kind === 'none')
    return {
      by: 'hash',
      hashes: answers,
      aggregate: aggregateHashStates(answers.map(answer => answer.state)),
      fileListSources: sources,
    }
  const found: UsenetUnitState[] = []
  const hashes = await Promise.all(
    answers.map(async (answer): Promise<UsenetHashAvailability> => {
      const source = sources.find(entry => entry.id === answer.hash)
      if (!source) return answer
      const copy = await prowlarrCopy(config, source, request, call)
      if (copy.state === 'not_configured' || (copy.state === 'not_checked' && !copy.refreshing)) return answer
      found.push(copy.state)
      return { ...copy, ...(answer.providers_checked ? { providers_checked: answer.providers_checked } : {}) }
    }),
  )
  const unsearched = found.length < sources.length
  return {
    by: 'hash',
    hashes,
    aggregate: aggregateHashStates(hashes.map(hash => hash.state)),
    prowlarr: unsearched && found.every(state => state === 'available') ? 'searchable' : 'found',
    fileListSources: sources,
  }
}

export function resolveUsenetCopies(
  config: Config,
  requests: readonly CopyRequest[],
  lookups: SourceLookups = sourceLookups(config),
): Promise<UsenetCopies[]> {
  const call: CallState = { refreshed: new Set(), started: new Set(), lookups }
  return Promise.all(requests.map(request => resolveCopies(config, request, call)))
}

export function cancelCopyChecks(config: Config, release: Release): void {
  for (const source of fileListSources(config, release, () => 'no_match')) cancelSourceCheck(config, source.id)
}

export function searchInBackground(
  config: Config,
  item: { source: PrivateSource; release: Release; result: ResultItem | undefined },
): Promise<UsenetSourceOutcome> {
  return resolveSource(config, item.source, searchContext(item.result, item.release), { background: true })
}

export async function usenetAvailability(
  config: Config,
  selections: { key: string; release: number; identity?: string }[],
  results: ResultItem[],
  {
    refresh = false,
    search = [],
    verify = [],
    cancelVerify = [],
  }: {
    refresh?: boolean
    search?: DownloadSelectionRef[]
    verify?: DownloadSelectionRef[]
    cancelVerify?: DownloadSelectionRef[]
  } = {},
): Promise<UsenetAvailabilityResult[]> {
  const resultsByKey = new Map(results.map(result => [result.key, result]))
  const releaseAt = (row: DownloadSelectionRef) =>
    Number.isSafeInteger(row.release) && row.release >= 0 ? resultsByKey.get(row.key)?.releases[row.release] : undefined
  /** Usenet sends a release that covers more than its row only as a whole, so every upload of it needs a copy. */
  const sentOverUsenet = (row: DownloadSelectionRef, release: Release) =>
    wholeReleaseOf(resultsByKey.get(row.key)!, release) ? wholeRelease(release) : release
  const listed = selections.map(selection => {
    const release = releaseAt(selection)
    if (!release)
      throw new UsenetSelectionError(
        400,
        'The selected release no longer exists. Refresh the results before checking availability.',
      )
    const identity = releaseIdentity(release)
    if (selection.identity !== undefined && selection.identity !== identity) {
      throw new UsenetSelectionError(
        409,
        'The selected release changed. Refresh the results before checking availability.',
      )
    }
    return { selection, release, identity }
  })
  const selected = listed.filter(({ release }) => !releaseForbidden(release))
  for (const row of cancelVerify) {
    const release = releaseAt(row)
    if (release) cancelCopyChecks(config, sentOverUsenet(row, release))
  }
  const searched = new Set(search.map(rowKey))
  const verified = new Set(verify.map(rowKey))
  const copies = await resolveUsenetCopies(
    config,
    selected.map(({ selection, release }) => ({
      release: sentOverUsenet(selection, release),
      result: resultsByKey.get(selection.key),
      intent: searched.has(rowKey(selection)) ? 'search' : verified.has(rowKey(selection)) ? 'check' : 'look',
      refresh,
    })),
  )
  return selected.map(({ selection, identity }, index) => {
    const found = copies[index]
    const hashes = found.hashes.map(hash =>
      hash.file_names && hash.file_names.length > FILE_NAME_LIMIT
        ? { ...hash, files_known: false, file_names: hash.file_names.slice(0, FILE_NAME_LIMIT) }
        : hash,
    )
    const marker =
      found.by === 'file_list' || found.prowlarr === 'found'
        ? { search: 'prowlarr' as const }
        : found.prowlarr === 'searchable'
          ? { fallback: 'prowlarr' as const }
          : {}
    return {
      key: selection.key,
      release: selection.release,
      identity,
      hashes,
      aggregate: found.aggregate,
      ...marker,
      ...availabilityMetadata(found.hashes),
    }
  })
}
