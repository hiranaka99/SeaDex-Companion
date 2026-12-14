import type { Config, ResultItem } from './types.js'
import type {
  BulkSubmissionResult,
  DownloadJob,
  DownloadProtocol,
  DownloadReceipt,
  DownloadSelectionRef,
  DownloadUnitEntry,
  DownloadUnitFailure,
} from '../shared/download-contracts.js'
import { jobResult } from '../shared/download-contracts.js'
import { currentGeneration } from './config-generation.js'
import type { StoredPlan } from './download-plans.js'
import { planDownloads } from './download-preflight.js'
import { downloadJobs } from './download-jobs.js'
import { invalidateProgressSnapshot } from './download-progress.js'
import {
  addDownloadRecord,
  markDownloadRemoved,
  setDownloadNative,
  widenDownloadRecord,
  type LibraryTarget,
} from './download-store.js'
import {
  CLIENT_FOR_PROTOCOL,
  type DownloadClientAdapter,
  type DownloadClients,
  type SubmissionUnit,
} from './download-client-types.js'
import { HttpError } from './http-error.js'
import { errorMessage } from '../shared/errors.js'
import { forEachBounded } from './concurrency.js'
import { rowKey } from '../shared/ids.js'
import { seasonPart } from '../shared/season-parts.js'
import { selectedEpisodes } from '../shared/download-plan.js'
import { wholeRelease } from '../shared/split-season.js'

/** A plan failed acceptance validation; the status is the HTTP status the route reports. */
export class PlanRejected extends HttpError {
  constructor(status: number, message: string) {
    super(status, message, { ok: false })
  }
}

const UNSETTLED = 'The submission did not settle; check the download client before retrying.'

/**
 * How many units of one job each client is sent at once. A torrent add may wait seconds for magnet metadata before
 * its files are chosen; a Usenet send fetches its NZB from the indexer first, so it stays the gentler.
 */
export const SUBMISSION_LIMITS: Readonly<Record<DownloadProtocol, number>> = { torrent: 4, usenet: 2 }

// One submission chain: a second confirmation of the same plan can never race a
// first one into a duplicate NZB or torrent, whatever the client-side debounce says.
let acceptanceChain: Promise<unknown> = Promise.resolve()
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = acceptanceChain.then(task, task)
  acceptanceChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export interface AcknowledgeFlags {
  whole_source?: boolean
  disk_space?: boolean
}

const unitLabel = (unit: { labels: string[]; source_hash: string }): string =>
  unit.labels.join(' / ') || unit.source_hash

/** The library card a unit belongs to, saved with its record so progress stays readable after rescans. */
function cardFor(unit: SubmissionUnit, resultsByKey: Map<string, ResultItem>) {
  const first = unit.selections[0]
  const result = first && resultsByKey.get(first.key)
  const listed = result?.releases[first.release]
  if (!result || !listed) return undefined
  // A whole-release send downloads the release on every split season, not the card's season files.
  const release = unit.whole_release ? wholeRelease(listed) : listed
  return {
    title: result.title || result.key,
    season: result.season ?? null,
    part: release.part || '',
    release_group: release.releaseGroup,
    tracker: release.tracker,
    size: release.size ?? 0,
  }
}

/** The library seasons a source is downloaded for, so its import can be confirmed against later scans. */
function libraryTargets(unit: SubmissionUnit, resultsById: Map<string, ResultItem>): LibraryTarget[] {
  const selections = [...unit.selections, ...(unit.links ?? [])]
  const targets = new Map<string, LibraryTarget>()
  for (const selection of selections) {
    const result = resultsById.get(selection.key)
    const release = result?.releases?.[selection.release]
    if (!result?.library_key || !release) continue
    // Kept so a later size mismatch can be told apart from files the library already held; left out when unknown.
    const localSize = seasonPart(result, release.part)?.localSize
    const choice = release.episode_selection
    const episodes = choice && (unit.whole_release ? choice.covered : selectedEpisodes(choice))
    const target: LibraryTarget = {
      key: result.library_key,
      season: result.season ?? null,
      part: release.part || '',
      group: release.releaseGroup,
      ...(episodes?.length ? { episodes } : {}),
      ...(localSize === undefined ? {} : { local_size: localSize }),
    }
    targets.set(JSON.stringify(target), target)
  }
  return [...targets.values()]
}

/**
 * Accepts an expiring review plan: re-runs the full preflight against live state,
 * re-validates generation and acknowledgements, then submits each surviving unit with
 * an intent record written before any client mutation. Blocked review rows become
 * per-row failures; the rest still submit.
 */
export async function acceptDownloadPlan(
  config: Config,
  plan: StoredPlan,
  acknowledge: AcknowledgeFlags | undefined,
  results: ResultItem[],
  clients: DownloadClients,
): Promise<{ job: DownloadJob; completion: Promise<BulkSubmissionResult> }> {
  if (plan.config_generation !== currentGeneration()) {
    throw new PlanRejected(409, 'Settings changed after this review. Re-run the review before submitting.')
  }
  // Plans pin only the selections the review could resolve; a fully blocked review has nothing to send.
  if (!plan.selections.length)
    throw new PlanRejected(
      409,
      'Nothing in this review can be sent. Re-run the review after resolving the blocked releases.',
    )

  // A plan the live state no longer supports is rejected the same way as any other stale review. Its review's kind
  // applies, however many of its rows remain. Accepting reads stored Prowlarr results only, also for a single
  // release: it never costs a search or an NZB fetch.
  const { review, units } = await planDownloads(config, plan.selections, {
    results,
    clients,
    kind: plan.kind,
    stage: 'acceptance',
  }).catch((error: unknown) => {
    throw error instanceof HttpError ? new PlanRejected(error.status, error.message) : error
  })
  if (plan.config_generation !== currentGeneration()) {
    throw new PlanRejected(409, 'Settings changed during acceptance. Re-run the review before submitting.')
  }
  if (review.requires_whole_ack && !acknowledge?.whole_source) {
    throw new PlanRejected(
      409,
      'This batch sends whole Usenet sources including files you did not select. Re-open the review and confirm again.',
    )
  }
  if (review.requires_space_ack && !acknowledge?.disk_space) {
    throw new PlanRejected(
      409,
      'This batch needs disk space that could not be confirmed. Re-open the review and confirm again.',
    )
  }

  // Every requested row remains a job target, including rows blocked by the live review.
  const targets = plan.selections
  const targetByRow = new Map(targets.map(target => [rowKey(target), target]))
  const blockedRows = new Set(review.blocked.map(rowKey))
  const sendable = (selections: DownloadSelectionRef[]) =>
    selections.filter(selection => !blockedRows.has(rowKey(selection)) && targetByRow.has(rowKey(selection)))

  const failures: DownloadUnitFailure[] = review.blocked.flatMap(blocked => {
    const pinned = targetByRow.get(rowKey(blocked))
    return pinned
      ? [
          {
            protocol: pinned.protocol,
            label: `${blocked.key}#${blocked.release}`,
            code: blocked.code,
            error: blocked.reason,
            selections: [{ key: blocked.key, release: blocked.release }],
          },
        ]
      : []
  })
  const existing: DownloadUnitEntry[] = units
    .filter(unit => unit.status === 'existing')
    .map(unit => ({
      unit_id: unit.unit_id,
      protocol: unit.protocol,
      source_hash: unit.source_hash,
      label: unit.labels[0] || unit.source_hash,
      selections: sendable(unit.selections),
      record_id: unit.existing_record_id,
      native_id: unit.existing_native_id,
    }))
    .filter(entry => entry.selections.length)
  const newUnits = units
    .filter(unit => unit.status === 'new')
    .map(unit => ({ ...unit, selections: sendable(unit.selections) }))
    .filter(unit => unit.selections.length)

  const job = downloadJobs.begin(
    targets.map(({ key, release, identity, protocol }) => ({ key, release, identity, protocol })),
    newUnits.map(unit => ({
      unit_id: unit.unit_id,
      protocol: unit.protocol,
      source_hash: unit.source_hash,
      label: unitLabel(unit),
      selections: unit.selections,
    })),
    { existing, failures },
  )

  const resultsByKey = new Map(results.map(result => [result.key, result]))
  const completion = serialized(async () => {
    try {
      await sendConcurrently(newUnits, unit => {
        const library = libraryTargets(unit, resultsByKey)
        return unit.widens && unit.existing_record_id
          ? widenUnit(clients[unit.protocol], job.id, unit, library)
          : submitUnit(clients[unit.protocol], job.id, unit, cardFor(unit, resultsByKey), library)
      })
      return jobResult(downloadJobs.finish(job.id))
    } catch (error) {
      try {
        downloadJobs.finish(job.id, `Submission stopped: ${errorMessage(error)}`)
      } catch (storageError) {
        throw new AggregateError(
          [error, storageError],
          `Submission stopped and the job could not be finalized: ${errorMessage(error)}; ${errorMessage(storageError)}`,
          { cause: storageError },
        )
      }
      throw error
    }
  })
  return { job, completion }
}

/**
 * Sends the units of one job: the torrent and Usenet units as two streams side by side, each holding at most its
 * client's `SUBMISSION_LIMITS` sends at once, in the order given. A unit that throws means ownership could not be
 * persisted: no further unit of either stream is started, the sends already running settle and report, and then the
 * first such error is thrown. The units never started stay pending, for the finish to report as unsettled.
 */
async function sendConcurrently(
  units: readonly SubmissionUnit[],
  send: (unit: SubmissionUnit) => Promise<void>,
): Promise<void> {
  // Set by the first unit that throws; read by every worker before it starts another unit.
  const stop: { error?: unknown; stopped: boolean } = { stopped: false }
  const stream = (queue: SubmissionUnit[], limit: number) =>
    forEachBounded(
      queue,
      limit,
      async unit => {
        try {
          await send(unit)
        } catch (error) {
          if (!stop.stopped) Object.assign(stop, { stopped: true, error })
        }
      },
      () => stop.stopped,
    )
  await Promise.all(
    (Object.keys(SUBMISSION_LIMITS) as DownloadProtocol[]).map(protocol =>
      stream(
        units.filter(unit => unit.protocol === protocol),
        SUBMISSION_LIMITS[protocol],
      ),
    ),
  )
  if (stop.stopped) throw stop.error
}

/**
 * Sends one unit. The intent record is durable before the client is asked, so a crash or an
 * unanswered request leaves an unconfirmed record rather than an untracked download. A failed
 * ledger write after acceptance stops the whole job: nothing further may be sent blind. The job
 * records the accepted unit in memory and writes it with the next flush or the finish.
 */
async function submitUnit(
  client: DownloadClientAdapter,
  jobId: string,
  unit: SubmissionUnit,
  card: ReturnType<typeof cardFor>,
  library: LibraryTarget[],
): Promise<void> {
  const record = addDownloadRecord({
    protocol: client.protocol,
    client: client.client,
    endpoint: client.endpointId,
    state: 'acceptance_unknown',
    source_hash: unit.source_hash,
    ...(unit.sourceAlias ? { source_alias: unit.sourceAlias } : {}),
    category: unit.category,
    ...client.recordFields(unit),
    provider: unit.provider,
    proof: unit.proof,
    nzb_name: unit.nzb_name,
    card,
    labels: unit.labels,
    rows: [...unit.selections, ...(unit.links || [])],
    library,
  })
  let accepted = false
  let forgotten = false
  let storageError: unknown
  const durably = <Result>(write: () => Result): Result => {
    try {
      return write()
    } catch (error) {
      storageError = error
      throw error
    }
  }
  try {
    const nativeId = await client.submit(unit, {
      accepted: nativeIds => {
        accepted = true
        durably(() => setDownloadNative(record.id, nativeIds))
      },
      forgotten: () => {
        markDownloadRemoved(record.id)
        forgotten = true
      },
    })
    downloadJobs.added(jobId, unit.unit_id, { record_id: record.id, native_id: nativeId })
  } catch (error) {
    const ambiguity = client.ambiguity(error)
    // A submission the client certainly never took leaves no record; an uncertain one keeps it for reconciliation.
    if (!accepted && !forgotten && ambiguity === null) markDownloadRemoved(record.id)
    downloadJobs.failure(jobId, {
      unit_id: unit.unit_id,
      protocol: client.protocol,
      record_id: record.id,
      source_hash: unit.source_hash,
      label: unitLabel(unit),
      code: ambiguity !== null ? 'acceptance_unknown' : storageError ? 'storage' : 'client',
      error: ambiguity ?? errorMessage(error),
      selections: unit.selections,
    })
    if (storageError) throw storageError
  } finally {
    invalidateProgressSnapshot()
  }
}

/**
 * Switches on more files of a torrent the app already added. Its record grows once the client took the change; a
 * refused change leaves the record as it was.
 */
async function widenUnit(
  client: DownloadClientAdapter,
  jobId: string,
  unit: SubmissionUnit,
  library: LibraryTarget[],
): Promise<void> {
  const recordId = unit.existing_record_id!
  let storageError: unknown
  try {
    const nativeId = await client.submit(unit, {
      accepted: () => {
        try {
          widenDownloadRecord(recordId, {
            scope: client.recordFields(unit).scope,
            rows: [...unit.selections, ...(unit.links || [])],
            library,
            labels: unit.labels,
          })
        } catch (error) {
          storageError = error
          throw error
        }
      },
      forgotten: () => undefined,
    })
    downloadJobs.added(jobId, unit.unit_id, { record_id: recordId, native_id: nativeId })
  } catch (error) {
    downloadJobs.failure(jobId, {
      unit_id: unit.unit_id,
      protocol: client.protocol,
      record_id: recordId,
      source_hash: unit.source_hash,
      label: unitLabel(unit),
      code: storageError ? 'storage' : 'client',
      error: errorMessage(error),
      selections: unit.selections,
    })
    if (storageError) throw storageError
  } finally {
    invalidateProgressSnapshot()
  }
}

/** Builds a single-release receipt from every required source in its job. */
export function receiptFromJob(job: DownloadJob): DownloadReceipt | { error: string } {
  const failures: DownloadUnitFailure[] = [
    ...job.failures,
    ...job.pending.map(unit => ({ ...unit, code: 'acceptance_unknown', error: UNSETTLED })),
  ]
  const entry = job.added[0] || job.existing[0] || failures[0]
  if (!entry) return { error: UNSETTLED }
  const successful = job.added.length + job.existing.length
  return {
    ok: job.finished && failures.length === 0,
    record_id: entry.record_id || '',
    native_id: 'native_id' in entry ? entry.native_id || '' : '',
    protocol: entry.protocol,
    client: CLIENT_FOR_PROTOCOL[entry.protocol],
    source_hash: entry.source_hash || '',
    category: '',
    ...(failures.some(failure => failure.code === 'acceptance_unknown') ? { acceptance_unknown: true } : {}),
    ...(failures.length
      ? {
          failures,
          error: `${successful ? `${successful} source(s) ready, but ` : ''}${failures.length} source(s) failed: ${failures.map(failure => `${failure.label}: ${failure.error}`).join('; ')}`,
        }
      : {}),
  }
}
