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
import type { StoredPlan, StoredPlanSelection } from './download-plans.js'
import { planDownloads, selectionLabel } from './download-preflight.js'
import { instanceImports } from './download-filing.js'
import { downloadJobs } from './download-jobs.js'
import { invalidateProgressSnapshot } from './download-progress.js'
import {
  addDownloadRecord,
  findDownloadRecord,
  linkDownloadRecord,
  markDownloadRemoved,
  setDownloadNative,
  widenDownloadRecord,
  type LibraryTarget,
  type OwnedDownloadRecord,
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
import { parseLibraryKey } from '../shared/arr-instances.js'
import { rowKey } from '../shared/ids.js'
import { seasonPart } from '../shared/season-parts.js'
import { selectedEpisodes } from '../shared/download-plan.js'
import { withCuts } from '../shared/episode-cuts.js'
import { wholeRelease } from '../shared/split-season.js'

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

function cardFor(
  unit: SubmissionUnit,
  resultsByKey: Map<string, ResultItem>,
  targetByRow: ReadonlyMap<string, StoredPlanSelection>,
) {
  const first = unit.selections[0]
  const result = first && resultsByKey.get(first.key)
  const listed = result?.releases[first.release]
  if (!result || !listed) return undefined
  const release = unit.whole_release ? wholeRelease(listed) : withCuts(listed, targetByRow.get(rowKey(first))?.cuts)
  return {
    title: result.title || result.key,
    season: result.season ?? null,
    part: release.part || '',
    release_group: release.releaseGroup,
    tracker: release.tracker,
    size: release.size ?? 0,
  }
}

function libraryTargets(unit: SubmissionUnit, resultsById: Map<string, ResultItem>): LibraryTarget[] {
  const selections = [...unit.selections, ...(unit.links ?? [])]
  const targets = new Map<string, LibraryTarget>()
  const elsewhere = new Set<string>()
  for (const selection of selections) {
    const result = resultsById.get(selection.key)
    const release = result?.releases?.[selection.release]
    if (!result?.library_key || !release) continue
    const localSize = seasonPart(result, release.part)?.localSize
    const choice = release.episode_selection
    const requested = choice && (unit.whole_release ? choice.covered : selectedEpisodes(choice))
    const sourceId = unit.sourceAlias ?? unit.source_hash
    const sources = [
      ...(release.torrent_files || []).map(({ hash, episodes }) => ({ id: hash.toLowerCase(), episodes })),
      ...(release.private_sources || []),
    ]
    const brought = sources.find(source => source.id === sourceId)?.episodes
    const both = requested && brought ? requested.filter(episode => brought.includes(episode)) : (requested ?? brought)
    const episodes = both?.length ? both : requested
    const target: LibraryTarget = {
      key: result.library_key,
      season: result.season ?? null,
      part: release.part || '',
      group: release.releaseGroup,
      ...(episodes?.length ? { episodes } : {}),
      ...(localSize === undefined ? {} : { local_size: localSize }),
      ...(release.mismatched_sizes ? { mismatched_sizes: release.mismatched_sizes } : {}),
    }
    const id = JSON.stringify(target)
    targets.set(id, target)
    if (!brought && sources.some(source => source.episodes)) elsewhere.add(id)
  }
  // A whole release can have a torrent per season, and the others bring nothing to that season.
  const own = [...targets].filter(([id]) => !elsewhere.has(id))
  return (own.length ? own : [...targets]).map(([, target]) => target)
}

/** An instance that does not watch the download's category never imports it, so its seasons are not followed. */
function importedBy(
  config: Config,
  download: Pick<OwnedDownloadRecord, 'protocol' | 'category'>,
  home: string,
): (libraryKey: string) => boolean {
  const instanceId = parseLibraryKey(home)?.instanceId ?? ''
  return libraryKey => instanceImports(config, libraryKey, { ...download, instanceId })
}

function followedTargets(config: Config, unit: SubmissionUnit, resultsById: Map<string, ResultItem>): LibraryTarget[] {
  const library = libraryTargets(unit, resultsById)
  const held = unit.existing_record_id ? findDownloadRecord(unit.existing_record_id) : null
  const home = (held?.library?.[0] ?? library[0])?.key
  if (!home) return library
  const imported = importedBy(config, held ?? unit, home)
  return library.filter(target => imported(target.key))
}

function linkCovered(
  config: Config,
  unit: SubmissionUnit,
  clients: DownloadClients,
  resultsById: Map<string, ResultItem>,
): void {
  const download = unit.existing_record_id ? findDownloadRecord(unit.existing_record_id) : null
  if (!download || !unit.selections.length) return
  const home = download.library?.[0]?.key
  const imported = home && importedBy(config, download, home)
  const rows = [...unit.selections, ...(unit.links || [])].filter(row => {
    const libraryKey = resultsById.get(row.key)?.library_key
    return !imported || !libraryKey || imported(libraryKey)
  })
  if (!rows.length) return
  const followed = home && download.endpoint === clients[download.protocol].endpointId
  linkDownloadRecord(download.id, {
    rows,
    library: followed ? followedTargets(config, unit, resultsById) : [],
    labels: unit.labels,
  })
}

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
  if (!plan.selections.length)
    throw new PlanRejected(
      409,
      'Nothing in this review can be sent. Re-run the review after resolving the blocked releases.',
    )

  // Accepting reads stored Prowlarr results only: it never costs a search or an NZB fetch.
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

  const targets = plan.selections
  const targetByRow = new Map(targets.map(target => [rowKey(target), target]))
  const blockedRows = new Set(review.blocked.map(rowKey))
  const sendable = (selections: DownloadSelectionRef[]) =>
    selections.filter(selection => !blockedRows.has(rowKey(selection)) && targetByRow.has(rowKey(selection)))

  const resultsByKey = new Map(results.map(result => [result.key, result]))
  const failures: DownloadUnitFailure[] = review.blocked.flatMap(blocked => {
    const pinned = targetByRow.get(rowKey(blocked))
    const result = resultsByKey.get(blocked.key)
    const release = result?.releases[blocked.release]
    return pinned
      ? [
          {
            protocol: pinned.protocol,
            label: result && release ? selectionLabel(result, release, pinned) : `${blocked.key}#${blocked.release}`,
            code: blocked.code,
            error: blocked.reason,
            selections: [{ key: blocked.key, release: blocked.release }],
          },
        ]
      : []
  })
  const covered = units
    .filter(unit => unit.status === 'existing')
    .map(unit => ({ ...unit, selections: sendable(unit.selections) }))
  const existing: DownloadUnitEntry[] = covered
    .map(unit => ({
      unit_id: unit.unit_id,
      protocol: unit.existing_protocol ?? unit.protocol,
      source_hash: unit.source_hash,
      label: unit.labels[0] || unit.source_hash,
      selections: unit.selections,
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

  const completion = serialized(async () => {
    try {
      for (const unit of covered) linkCovered(config, unit, clients, resultsByKey)
      if (covered.length) invalidateProgressSnapshot()
      await sendConcurrently(newUnits, unit => {
        const library = followedTargets(config, unit, resultsByKey)
        return unit.widens && unit.existing_record_id
          ? widenUnit(clients[unit.protocol], job.id, unit, library)
          : submitUnit(clients[unit.protocol], job.id, unit, cardFor(unit, resultsByKey, targetByRow), library)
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

async function sendConcurrently(
  units: readonly SubmissionUnit[],
  send: (unit: SubmissionUnit) => Promise<void>,
): Promise<void> {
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
 * The intent record is durable before the client is asked, so a crash leaves an unconfirmed record rather than an
 * untracked download. A failed ledger write after acceptance stops the whole job: nothing further may be sent blind.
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
    ...(job.existing.length && !job.added.length && !failures.length ? { covered: true } : {}),
    ...(failures.some(failure => failure.code === 'acceptance_unknown') ? { acceptance_unknown: true } : {}),
    ...(failures.length
      ? {
          failures,
          error: `${successful ? `${successful} source(s) ready, but ` : ''}${failures.length} source(s) failed: ${failures.map(failure => `${failure.label}: ${failure.error}`).join('; ')}`,
        }
      : {}),
  }
}
