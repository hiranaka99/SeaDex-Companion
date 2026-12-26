import { isInfoHash } from '../shared/ids.js'
import { isRecord } from '../shared/guards.js'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR } from './paths.js'
import { HttpError } from './http-error.js'
import { readJson, writeJsonAtomic } from './persistence.js'
import { liveChanged } from './live-changes.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import type {
  DownloadJob,
  DownloadProtocol,
  DownloadSelection,
  DownloadUnitEntry,
  DownloadUnitFailure,
} from '../shared/download-contracts.js'

export class DownloadJobConflict extends HttpError {
  constructor(message: string) {
    super(409, message, { ok: false })
  }
}

const RESTART_MESSAGE = 'The server restarted before this download settled. Check the download client before retrying.'

interface UnitSeed {
  unit_id: string
  protocol: DownloadProtocol
  source_hash: string
  label: string
  selections: DownloadUnitEntry['selections']
}

const object = (value: unknown): Record<string, unknown> | null => (isRecord(value) ? value : null)
const validProtocol = (value: unknown): value is DownloadProtocol => value === 'torrent' || value === 'usenet'
const text = (value: unknown, fallback = ''): string => (typeof value === 'string' && value ? value : fallback)

const validEntry = (value: unknown): value is DownloadUnitEntry => {
  const entry = object(value)
  return Boolean(
    entry &&
    typeof entry.unit_id === 'string' &&
    validProtocol(entry.protocol) &&
    typeof entry.source_hash === 'string' &&
    Array.isArray(entry.selections),
  )
}

const validFailure = (value: unknown): value is DownloadUnitFailure => {
  const failure = object(value)
  return Boolean(
    failure &&
    validProtocol(failure.protocol) &&
    typeof failure.label === 'string' &&
    typeof failure.error === 'string' &&
    Array.isArray(failure.selections),
  )
}

const validTargets = (value: unknown): value is DownloadSelection[] =>
  Array.isArray(value) &&
  value.every(raw => {
    const target = object(raw)
    return Boolean(
      target && typeof target.key === 'string' && Number.isInteger(target.release) && (target.release as number) >= 0,
    )
  })

function legacyUnit(
  value: unknown,
  label: string,
  fallbackSelections: { key: string; release: number }[],
): DownloadUnitEntry | null {
  if (!isInfoHash(value)) return null
  const hash = value.toLowerCase()
  return {
    unit_id: `torrent:${hash}`,
    protocol: 'torrent',
    source_hash: hash,
    native_id: hash,
    label: label || hash,
    selections: fallbackSelections,
  }
}

function decodeJobs(value: unknown): DownloadJob[] {
  const container = object(value)
  const rawJobs: unknown[] = Array.isArray(value)
    ? value
    : container?.version === 2 && Array.isArray(container.jobs)
      ? container.jobs
      : []
  return rawJobs.flatMap(raw => {
    const job = object(raw)
    if (!job || typeof job.id !== 'string' || typeof job.finished !== 'boolean' || !validTargets(job.targets)) return []
    const targets = job.targets
    const rows = targets.map(({ key, release }) => ({ key, release }))
    const labelsByHash = new Map<string, string>()
    if (Array.isArray(job.failures))
      for (const rawFailure of job.failures) {
        const failure = object(rawFailure)
        if (failure && isInfoHash(failure.hash))
          labelsByHash.set(failure.hash.toLowerCase(), text(failure.label, failure.hash.toLowerCase()))
      }
    const mapEntries = (items: unknown): DownloadUnitEntry[] =>
      Array.isArray(items)
        ? items.flatMap(item => {
            if (validEntry(item)) return [item]
            const unit = legacyUnit(item, isInfoHash(item) ? labelsByHash.get(item.toLowerCase()) || '' : '', rows)
            return unit ? [unit] : []
          })
        : []
    const failures: DownloadUnitFailure[] = Array.isArray(job.failures)
      ? job.failures.flatMap(failure => {
          if (validFailure(failure)) return [failure]
          const legacy = object(failure)
          if (legacy && isInfoHash(legacy.hash) && typeof legacy.error === 'string') {
            const hash = legacy.hash.toLowerCase()
            return [
              {
                unit_id: `torrent:${hash}`,
                protocol: 'torrent' as const,
                source_hash: hash,
                label: text(legacy.label, hash),
                code: 'failed',
                error: legacy.error,
                selections: rows,
              },
            ]
          }
          return []
        })
      : []
    return [
      {
        id: job.id,
        finished: job.finished === true,
        pending: mapEntries(job.pending),
        added: mapEntries(job.added),
        existing: mapEntries(job.existing),
        failures,
        targets,
      },
    ]
  })
}

const UNIT_FLUSH_DELAY_MS = 1000
const SAVE_RETRY_DELAY_MS = 30_000

/**
 * A job's begin is written before memory changes. A settled unit changes memory first and is written in batches: the
 * ledger already holds its ownership intent, so a crash only marks those units interrupted. A finish is written at once
 * but stands even when that fails, as a job that never ends would block every later send.
 */
export function createDownloadJobStore(
  storage: { read: () => unknown; write: (jobs: DownloadJob[]) => void },
  {
    flushDelayMs = UNIT_FLUSH_DELAY_MS,
    retryDelayMs = SAVE_RETRY_DELAY_MS,
    changed: notify = () => undefined,
  }: { flushDelayMs?: number; retryDelayMs?: number; changed?: () => void } = {},
) {
  let jobs: DownloadJob[] = []
  let revision = 0
  const changed = () => {
    revision++
    notify()
  }
  let restored = false
  let pending: NodeJS.Timeout | null = null
  let saveFailing = false
  const unitOrder = new Map<string, Map<string, number>>()
  const inBeginOrder = <Entry extends { unit_id?: string }>(id: string, entries: Entry[]): Entry[] => {
    const order = unitOrder.get(id)
    if (!order) return entries
    const rank = (entry: Entry) => (entry.unit_id === undefined ? -1 : (order.get(entry.unit_id) ?? -1))
    return entries.toSorted((a, b) => rank(a) - rank(b))
  }
  const cancelFlush = () => {
    if (pending) clearTimeout(pending)
    pending = null
  }
  const save = (next: DownloadJob[]) => {
    storage.write(next)
    cancelFlush()
    saveFailing = false
    jobs = next
  }
  const saveOrRetry = () => {
    cancelFlush()
    try {
      storage.write(jobs)
      saveFailing = false
    } catch (error) {
      if (!saveFailing) log('WARNING', `Download job progress could not be saved: ${errorMessage(error)}`)
      saveFailing = true
      schedule(retryDelayMs)
    }
  }
  const schedule = (delayMs = flushDelayMs) => {
    if (pending) return
    pending = setTimeout(saveOrRetry, delayMs)
    pending.unref()
  }
  const indexOf = (id: string): number => {
    const index = jobs.findIndex(job => job.id === id)
    if (index < 0) throw new Error('Download job not found')
    return index
  }
  const replaced = (id: string, change: (job: DownloadJob) => DownloadJob): DownloadJob[] => {
    const index = indexOf(id)
    return jobs.with(index, change(jobs[index]))
  }
  const settle = (id: string, unitId: string, change: (job: DownloadJob, unit: DownloadUnitEntry) => DownloadJob) => {
    jobs = replaced(id, job => {
      const unit = job.pending.find(candidate => candidate.unit_id === unitId)
      return unit ? change({ ...job, pending: job.pending.filter(candidate => candidate !== unit) }, unit) : job
    })
    schedule()
    changed()
  }
  return {
    restore() {
      if (restored) return
      restored = true
      const next = decodeJobs(storage.read()).slice(-20)
      let interrupted = false
      for (const job of next)
        if (!job.finished) {
          interrupted = true
          job.failures.push(...job.pending.map(unit => ({ ...unit, code: 'interrupted', error: RESTART_MESSAGE })))
          job.pending = []
          job.finished = true
        }
      if (interrupted) save(next)
      else jobs = next
      revision++
    },
    revision: () => revision,
    get(id?: string): DownloadJob | null {
      const job = id ? jobs.find(job => job.id === id) : jobs.at(-1)
      return job ? structuredClone(job) : null
    },
    active(): boolean {
      return jobs.some(job => !job.finished)
    },
    activeId(): string | null {
      return jobs.find(job => !job.finished)?.id ?? null
    },
    begin(
      targets: DownloadSelection[],
      units: UnitSeed[],
      initial?: { existing?: DownloadUnitEntry[]; failures?: DownloadUnitFailure[] },
    ): DownloadJob {
      restored = true
      if (jobs.some(job => !job.finished))
        throw new DownloadJobConflict('Another download operation is already running')
      const job: DownloadJob = structuredClone({
        id: randomUUID(),
        finished: false,
        pending: units,
        added: [],
        failures: initial?.failures || [],
        existing: initial?.existing || [],
        targets,
      })
      save([...jobs.slice(-19), job])
      unitOrder.set(job.id, new Map(units.map((unit, index) => [unit.unit_id, index])))
      changed()
      return structuredClone(job)
    },
    added(id: string, unitId: string, extra?: { record_id?: string; native_id?: string }): void {
      settle(id, unitId, (job, unit) => ({ ...job, added: [...job.added, { ...unit, ...extra }] }))
    },
    failure(id: string, failure: DownloadUnitFailure): void {
      const change = (job: DownloadJob): DownloadJob => ({
        ...job,
        pending: job.pending.filter(unit => unit.unit_id !== failure.unit_id),
        failures: [...job.failures, structuredClone(failure)],
      })
      if (failure.code === 'storage') save(replaced(id, change))
      else {
        jobs = replaced(id, change)
        schedule()
      }
      changed()
    },
    finish(id: string, error = 'The download did not settle; check the client before retrying.'): DownloadJob {
      jobs = replaced(id, job => ({
        ...job,
        added: inBeginOrder(id, job.added),
        failures: inBeginOrder(id, [
          ...job.failures,
          ...job.pending.map(unit => ({ ...unit, code: 'unsettled', error })),
        ]),
        pending: [],
        finished: true,
      }))
      saveOrRetry()
      unitOrder.delete(id)
      changed()
      return structuredClone(jobs[indexOf(id)])
    },
    flush(): void {
      if (pending) {
        cancelFlush()
        storage.write(jobs)
      }
    },
  }
}

const JOBS_FILE = join(DATA_DIR, 'download_jobs.json')
export const downloadJobs = createDownloadJobStore(
  {
    read: () => readJson<unknown>(JOBS_FILE, []),
    write: jobs => writeJsonAtomic(JOBS_FILE, { version: 2, jobs }),
  },
  { changed: () => liveChanged('download_job') },
)
