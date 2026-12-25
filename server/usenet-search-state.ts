import type {
  UsenetCandidate,
  UsenetFailureCode,
  UsenetHashAvailability,
  UsenetProof,
} from '../shared/usenet-contracts.js'
import type {
  PeekedCandidate,
  PeekedIndexer,
  PeekedRecord,
  SearchedIndexer,
  SearchRecord,
} from './usenet-search-store.js'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const PROVEN_FRESH_MS = 30 * DAY
const CANDIDATES_FRESH_MS = 7 * DAY
const ABSENT_FRESH_STEPS_MS = [DAY, 3 * DAY, 7 * DAY, 30 * DAY]
export const RETRY_MIN_MS = MINUTE

const FETCH_FAILURE: Record<UsenetFailureCode, string> = {
  rate_limited: 'is limiting NZB downloads for now',
  unauthorized: 'refused the NZB download; check the indexer in Prowlarr',
  server: 'could not send the NZB',
  timeout: 'did not send the NZB in time',
  network: 'could not be reached for the NZB',
  invalid_response: 'did not send a usable NZB',
  invalid_config: 'is turned off in Prowlarr',
}

export type SearchState = 'available' | 'unverified' | 'no_match' | 'lookup_failed' | 'not_checked'

export interface SearchRecordState {
  state: SearchState
  entry_id?: string
  proof?: UsenetProof
  failed?: { indexer_id: number; indexer: string; code?: UsenetFailureCode; retry_at: number }
  fresh_until: number
  stale: boolean
  ask: number[]
}

export type Standing = 'proven' | 'graded' | 'blocked' | 'unchecked' | 'rejected'

const SENT_AUTOMATICALLY: ReadonlySet<UsenetProof> = new Set<UsenetProof>(['exact', 'near_exact'])

const isProven = ({ check, rejected }: PeekedCandidate): boolean =>
  Boolean(check && !check.unavailable && !rejected && SENT_AUTOMATICALLY.has(check.proof))

/** A failure later than now was dated before the system clock was set back, and its retry time with it. */
export const retryDue = (failedAt: number, retryAt: number, now: number): boolean => now >= retryAt || now < failedAt

export function standing(candidate: PeekedCandidate, now: number): Standing {
  if (candidate.rejected) return 'rejected'
  const check = candidate.check
  if (!check) return 'unchecked'
  if (!check.unavailable) return isProven(candidate) ? 'proven' : 'graded'
  if (retryDue(check.at, check.unavailable.retry_at, now)) return 'unchecked'
  return check.unavailable.code === 'invalid_response' ? 'graded' : 'blocked'
}

const gradedAt = (candidate: PeekedCandidate): number =>
  candidate.check && !candidate.check.unavailable ? candidate.check.at : 0

export const lastCheckedAt = (record: PeekedRecord): number =>
  Math.max(record.searched_at, ...record.candidates.map(gradedAt))

/** Records of 3.5.3 and earlier hold one run of absences for all their indexers. */
const absencesOf = (record: PeekedRecord, indexer: PeekedIndexer): number =>
  record.candidates.length ? 0 : (indexer.absences ?? (indexer.answered ? (record.negative_streak ?? 1) : 0))

/** Records of 3.6.3 and earlier mark an indexer skipped for its daily limit only by an answer older than `searched_at`. */
const wasSkipped = (record: PeekedRecord, indexer: PeekedIndexer): boolean =>
  indexer.answered && (indexer.skipped === true || indexer.at < record.searched_at)

function dueTimes(record: PeekedRecord, listed: readonly PeekedIndexer[], now: number): number[] {
  const known = record.candidates.length > 0
  const proven = record.candidates.some(isProven)
  const freshFor = (indexer: PeekedIndexer): number => {
    if (known) return proven ? PROVEN_FRESH_MS : CANDIDATES_FRESH_MS
    const step = Math.min(Math.max(absencesOf(record, indexer), 1), ABSENT_FRESH_STEPS_MS.length) - 1
    return ABSENT_FRESH_STEPS_MS[step]
  }
  return listed.map(indexer => {
    if (!indexer.answered) {
      const retryAt = Math.max(indexer.retry_at ?? record.retry_at, indexer.at + RETRY_MIN_MS)
      return retryDue(indexer.at, retryAt, now) ? Math.min(retryAt, now) : retryAt
    }
    if (wasSkipped(record, indexer)) return Math.min(record.searched_at, now)
    const wait = freshFor(indexer)
    if (known) return lastCheckedAt(record) + wait
    const together = listed.filter(other => other.answered && !wasSkipped(record, other) && freshFor(other) === wait)
    return Math.min(...together.map(other => other.at)) + wait
  })
}

/**
 * The state and freshness of a search record. `enabled` is Prowlarr's current Usenet indexers; without it
 * only the record's own indexers are judged.
 *
 * | Stored result | State | Fresh for |
 * | --- | --- | --- |
 * | A candidate proven (`exact`, `near_exact`) and not rejected | `available` | 30 days |
 * | A candidate whose fetch failed and may not be retried yet, none proven | `lookup_failed` | 7 days |
 * | A candidate graded or rejected, none proven | `no_match` | 7 days |
 * | Candidates, none checked | `unverified` | 7 days |
 * | No candidate, an indexer has not answered | `lookup_failed` | that indexer until its retry time, at least a minute |
 * | No candidate, every indexer answered | `no_match` | each indexer 1, 3, 7, then 30 days on its own absences |
 * | No record, or nothing asked yet | `not_checked` | |
 *
 * A record is stale once an enabled indexer is due, was skipped for its daily limit, or is missing from it; `ask` names
 * only those indexers.
 */
export function searchRecordState(
  record: PeekedRecord | undefined,
  now: number,
  enabled?: readonly { id: number }[],
): SearchRecordState {
  const everyone = (enabled ?? []).map(indexer => indexer.id)
  if (!record) return { state: 'not_checked', fresh_until: 0, stale: true, ask: everyone }
  const wanted = enabled && new Set(everyone)
  const listed = record.indexers.filter(indexer => !wanted || wanted.has(indexer.id))
  const due = dueTimes(record, listed, now)
  const silent = listed.findIndex(indexer => !indexer.answered)
  const standings = record.candidates.map(candidate => standing(candidate, now))
  const proven = record.candidates[standings.indexOf('proven')]
  const blocked = record.candidates[standings.indexOf('blocked')]

  let state: SearchState
  let failed: SearchRecordState['failed']
  if (proven) {
    state = 'available'
  } else if (record.candidates.length) {
    if (blocked) {
      state = 'lookup_failed'
      const { code, retry_at } = blocked.check!.unavailable!
      failed = { indexer_id: blocked.indexer_id, indexer: blocked.indexer, code, retry_at }
    } else state = standings.some(entry => entry === 'graded' || entry === 'rejected') ? 'no_match' : 'unverified'
  } else if (silent >= 0) {
    state = 'lookup_failed'
    failed = { indexer_id: listed[silent].id, indexer: listed[silent].name, retry_at: due[silent] }
  } else state = listed.length ? 'no_match' : 'not_checked'

  const asked = new Set(record.indexers.map(indexer => indexer.id))
  const ask = [
    ...everyone.filter(id => !asked.has(id)),
    ...listed.filter((_, index) => now >= due[index]).map(indexer => indexer.id),
  ]
  return {
    state,
    ...(proven ? { entry_id: proven.entry_id, proof: proven.check!.proof } : {}),
    ...(failed ? { failed } : {}),
    fresh_until: due.length ? Math.min(...due) : 0,
    stale: ask.length > 0 || !due.length,
    ask,
  }
}

export interface IndexerOutcome {
  id: number
  name: string
  outcome: 'answered' | 'failed' | 'skipped' | 'not_asked'
  retry_at: number
}

export function recordOutcomes(
  current: PeekedRecord | undefined,
  outcomes: readonly IndexerOutcome[],
  at: number,
  { found }: { found: boolean },
): Omit<SearchRecord, 'source_id' | 'fingerprint' | 'candidates'> {
  const previous = new Map(current?.indexers.map(indexer => [indexer.id, indexer]))
  const runs = new Map<number, number>()
  const answers: number[] = []
  for (const { id, outcome } of outcomes) {
    const old = previous.get(id)
    if (current && old) runs.set(id, absencesOf(current, old) + (outcome === 'answered' ? 1 : 0))
    if (outcome === 'answered') answers.push(at)
    else if (outcome === 'not_asked' && current && old?.answered && !wasSkipped(current, old)) answers.push(old.at)
  }
  // An added indexer takes over the run of the others, so that they are asked together from then on.
  const streak = current?.candidates.length ? 0 : (current?.negative_streak ?? 0)
  const joined = Math.max(1, Math.min(streak + 1, ...runs.values()))

  const indexers: SearchedIndexer[] = []
  for (const { id, name, outcome, retry_at } of outcomes) {
    const old = previous.get(id)
    const run = found ? {} : { absences: runs.get(id) ?? (outcome === 'answered' ? joined : 0) }
    if (outcome === 'answered') indexers.push({ id, name, answered: true, at, ...run })
    else if (outcome === 'failed') indexers.push({ id, name, answered: false, at, retry_at, ...run })
    else if (current && old?.answered) {
      const skipped = outcome === 'skipped' || wasSkipped(current, old)
      indexers.push({ id, name, answered: true, at: old.at, ...(skipped ? { skipped } : {}), ...run })
    } else if (old)
      indexers.push({
        id,
        name,
        answered: false,
        at: old.at,
        retry_at: old.retry_at ?? current?.retry_at ?? 0,
        ...run,
      })
  }
  const retries = indexers.flatMap(indexer => indexer.retry_at ?? [])
  const shared =
    !found && indexers.length === outcomes.length ? Math.min(...indexers.map(indexer => indexer.absences ?? 0)) : 0
  return {
    searched_at: answers.length ? Math.min(...answers) : (current?.searched_at ?? at),
    last_attempt_at: at,
    retry_at: retries.length ? Math.max(at + RETRY_MIN_MS, Math.min(...retries)) : 0,
    ...(shared ? { negative_streak: shared } : {}),
    indexers,
  }
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

function isoTime(time: number): string | undefined {
  const date = new Date(time)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function publicCandidate(candidate: PeekedCandidate, now: number): UsenetCandidate {
  const check = candidate.check
  const graded = check && !check.unavailable ? check : undefined
  const failed =
    check?.unavailable && !retryDue(check.at, check.unavailable.retry_at, now) ? check.unavailable : undefined
  const posted = candidate.posted_at === undefined ? undefined : isoTime(candidate.posted_at)
  return {
    entry_id: candidate.entry_id,
    title: candidate.title,
    indexer: candidate.indexer,
    ...(candidate.size !== null ? { size: candidate.size } : {}),
    ...(candidate.info_url ? { info_url: candidate.info_url } : {}),
    files_matched: graded?.files_matched ?? 0,
    names_matched: graded?.names_matched ?? 0,
    files_expected: check?.files_expected ?? 0,
    sizes_known: graded?.sizes_known ?? false,
    ...(failed ? { unavailable: `${candidate.indexer} ${FETCH_FAILURE[failed.code]}.` } : {}),
    checked: Boolean(graded),
    ...(graded ? { proof: graded.proof } : {}),
    ...(posted ? { posted_at: posted } : {}),
    ...(candidate.files !== undefined ? { files: candidate.files } : {}),
    ...(candidate.rejected ? { rejected: true } : {}),
  }
}

export function matchAvailability(sourceId: string, candidate: PeekedCandidate): UsenetHashAvailability {
  return {
    hash: sourceId,
    state: 'available',
    provider: 'prowlarr',
    entry_id: candidate.entry_id,
    title: candidate.title,
    ...(candidate.size !== null ? { total_bytes: candidate.size } : {}),
    files_known: false,
    ...(candidate.files !== undefined ? { file_count: candidate.files } : {}),
    ...(candidate.check ? { proof: candidate.check.proof } : {}),
  }
}

export const notConfigured = (sourceId: string, reason: string): UsenetHashAvailability => ({
  hash: sourceId,
  state: 'not_configured',
  provider: 'prowlarr',
  error: reason,
})

export const failedAvailability = (
  sourceId: string,
  code: UsenetFailureCode,
  message: string,
): UsenetHashAvailability => ({
  hash: sourceId,
  state: 'lookup_failed',
  provider: 'prowlarr',
  error_code: code,
  error: message,
  providers_failed: ['prowlarr'],
})

function noMatchText(record: PeekedRecord, now: number): string {
  if (!record.candidates.length) return 'Prowlarr found no Usenet post that could be this release.'
  const found = plural(record.candidates.length, 'possible NZB')
  return record.candidates.some(candidate => standing(candidate, now) === 'unchecked')
    ? `Prowlarr found ${found}; none of those checked so far could be shown to be this release.`
    : `Prowlarr found ${found}, but none could be shown to be this release.`
}

function failedText(
  failed: NonNullable<SearchRecordState['failed']>,
  remembered: { code: UsenetFailureCode; message: string } | undefined,
): { code: UsenetFailureCode; message: string } {
  if (failed.code) return { code: failed.code, message: `${failed.indexer} ${FETCH_FAILURE[failed.code]}.` }
  if (!remembered) return { code: 'network', message: `${failed.indexer} did not answer the search.` }
  const named = remembered.message.includes(failed.indexer)
  return { code: remembered.code, message: named ? remembered.message : `${failed.indexer}: ${remembered.message}` }
}

export interface RecordRowContext {
  waiting?: string
  silent?: { code: UsenetFailureCode; message: string }
}

export function recordAvailability(
  record: PeekedRecord,
  derived: SearchRecordState,
  now: number,
  { waiting, silent }: RecordRowContext = {},
): UsenetHashAvailability {
  const base = { hash: record.source_id, provider: 'prowlarr' as const }
  const count = record.candidates.length
  const listed = count
    ? { candidate_count: count, candidates: record.candidates.map(candidate => publicCandidate(candidate, now)) }
    : {}
  const proven = record.candidates.find(candidate => candidate.entry_id === derived.entry_id)
  if (proven) return { ...matchAvailability(record.source_id, proven), candidate_count: count }
  if (derived.state === 'unverified')
    return { ...base, state: 'unverified', ...listed, ...(waiting ? { error: waiting } : {}) }
  if (derived.state === 'no_match') return { ...base, state: 'no_match', error: noMatchText(record, now), ...listed }
  const { code, message } = failedText(derived.failed!, silent)
  return { ...failedAvailability(record.source_id, code, message), ...listed }
}
