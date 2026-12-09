import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { nextScanTime } from '../shared/scan-schedule.js'
import type { ArrInstance } from '../shared/arr-instances.js'
import type { Status } from '../shared/contracts.js'
import { liveChanged } from './live-changes.js'
import { log } from './logging.js'
import { DATA_DIR } from './paths.js'
import { writeJsonAtomic } from './persistence.js'
import type { Config, ScanSchedule, ScanScope, ScanState, ScanTrigger } from './types.js'

const WEBHOOK_DEBOUNCE_SECONDS = 10
const SCHEDULE_STATE_FILE = resolve(DATA_DIR, 'scan_schedule_state.json')

type ArrSource = 'sonarr' | 'radarr'
/** Events announcing a new title. It is scanned whether or not the results know it yet. */
const ADD_EVENTS: Record<ArrSource, Set<string>> = {
  sonarr: new Set(['seriesadd']),
  radarr: new Set(['movieadded']),
}
/** Events announcing imported files. Only titles already in the results are rescanned, so imports of other shows cost nothing. */
const IMPORT_EVENTS: Record<ArrSource, Set<string>> = {
  sonarr: new Set(['download', 'importcomplete']),
  radarr: new Set(['download']),
}

/** True for a webhook event that reports imported files, which only matters for titles already in the results. */
export function isLibraryImportEvent(source: ArrSource, eventType: unknown): boolean {
  return IMPORT_EVENTS[source].has(String(eventType || '').toLowerCase())
}

/** When the schedule runs next after `after`, in seconds; null when it never does. */
export function nextScheduledTime(schedule: ScanSchedule, after: number): number | null {
  const next = nextScanTime(schedule, after * 1000)
  return next === null ? null : next / 1000
}

/** What a scan reports while it runs, which the status shows; whether it runs is the coordinator's to say. */
export type ScanProgress = Omit<ScanState, 'running'>

/**
 * A scan's status tags and notifications, which go on after it unlocks. The next scan waits for them, so its own tag
 * writes and notifications never overlap them.
 */
export interface PostScanWork {
  tags: Promise<void>
  notifications: Promise<void>
}

/** A scan the coordinator admitted, as the scan itself sees it. */
export interface AdmittedScan {
  /** Aborts when the scan is cancelled. */
  readonly signal: AbortSignal
  /** What the status showed when the scan was admitted. */
  readonly before: ScanProgress
  /** Changes what the status shows of the scan, and sends a status event. A function of its own, bound to the scan. */
  readonly report: (values: Partial<ScanProgress>) => void
  /** The last scan's status tags and notifications, which this scan waits for. */
  readonly previousPostScan: PostScanWork
  /** Hands over this scan's status tags and notifications; cancelling still stops them once the scan unlocked. */
  afterScan(work: PostScanWork): void
}

/** Starts a scan; the scan itself asks the coordinator in use to admit it. */
export type ScanStarter = (config: Config, trigger: ScanTrigger, scope: ScanScope) => Promise<void>

/** What the status reports of scans: the running scan's progress, the next scheduled scan and the queued one. */
export type ScanStatus = ScanState & Pick<Status, 'next_check' | 'webhook_scan'>

/**
 * Owns which scan runs and which waits: admission, the queue of scans asked for (manual, scheduled, webhook and
 * import follow-through), cancelling a scan or its post-scan work, the status fields of scans, and whether the scans
 * are idle. Every change to what `statusFields` reports sends a status event (`liveChanged('status')`).
 *
 * Two questions tell whether scans are in the way, and callers ask the one they need by name: `scanning` (a scan
 * holds the lock, so what it reads must not change) and `idle` (no scan runs and no scan's status tags or
 * notifications are in flight). The scans are **busy** whenever they are not idle.
 *
 * The queue's precedence: a manual scan is refused while a scan runs, and otherwise empties the queue and drops a
 * queued scheduled scan, since it scans what they would. Webhooks and import follow-through queue the titles they
 * name, and run as one scan of those titles once the debounce elapses; an import never postpones a scan already due.
 * A scheduled scan that comes due while a scan runs or one is queued is held as pending, once; a pending scheduled
 * scan runs as soon as nothing runs or is queued, and when the queue comes due first it runs in the queue's place as
 * one full scan.
 */
export interface ScanCoordinator {
  /** The fields the status reports of scans. */
  statusFields(): ScanStatus
  /** True while an admitted scan runs. */
  scanning(): boolean
  /**
   * Whether the scans are idle: resolves true once no scan runs and no scan's status tags or notifications are in
   * flight, or false as soon as a scan is found running, before or after the wait. The scans are **busy** while this
   * is false. Work that must not overlap a scan's writes to Sonarr, Radarr or Discord, or that ends the process, waits
   * for it; work that only must not change what a running scan reads asks `scanning` instead.
   */
  idle(): Promise<boolean>
  /** Resolves once the last scan's status tags and notifications are done. */
  postScanSettled(): Promise<void>
  /**
   * Admits `work`, a scan, unless one already runs: then null. The scan holds the lock until `work` settles, and its
   * outcome is what the returned promise settles with.
   */
  admit(work: (scan: AdmittedScan) => Promise<void>): Promise<void> | null
  /**
   * Cancels the running scan, or, when none runs, the last scan's status tags and notifications that go on after it
   * unlocked. False when there is nothing left to cancel.
   */
  cancel(): boolean
  /** Starts a manual scan of `scope` with `start`, after emptying the queue; false, starting nothing, while a scan runs. */
  startManual(config: Config, scope: ScanScope, start: ScanStarter): boolean
  /**
   * Queues an automatic scan of the title a Sonarr or Radarr webhook names, after the debounce. `known` says the title
   * is already in the scan results; import events are ignored for any other title.
   */
  queueWebhook(
    source: ArrSource,
    eventType: unknown,
    targetId?: unknown,
    now?: number,
    options?: { instanceId?: string; known?: boolean },
  ): { accepted: boolean; dueAt: number | null }
  /** Queues a rescan of one title so a finished download can be checked against the library. */
  queueImport(instance: Pick<ArrInstance, 'id'>, itemId: number, now?: number): void
  /** Starts with `start` the scan the queue or the schedule has due at `now`, if any, and waits for it. */
  runDue(config: Config, now: number | undefined, start: ScanStarter): Promise<void>
  /** Follows a changed schedule: a new schedule's next run is worked out again. */
  scheduleChanged(config: Config, now?: number): void
  /** Restores the schedule saved by the last process, as at startup, and skips a missed run when the schedule says so. */
  restoreSchedule(config: Config | null, now?: number): void
  /** Clears what the status shows of the last scan, as when the scanned data is cleared. */
  clearProgress(): void
}

const IDLE: ScanProgress = {
  progress: 0,
  total: 0,
  message: 'Idle',
  error: null,
  cancelled: false,
  trigger: null,
  source_errors: {},
}

const seconds = () => Date.now() / 1000

function buildScanCoordinator(): ScanCoordinator {
  let progress: ScanProgress = { ...IDLE }
  let active: AbortController | null = null
  let postScan: PostScanWork = { tags: Promise.resolve(), notifications: Promise.resolve() }
  /** The controller of the last scan while its status tags and notifications still run after it unlocked. */
  let postScanController: AbortController | null = null

  const queue: {
    dueAt: number | null
    sources: Set<ArrSource>
    sonarrIds: Set<number>
    radarrIds: Set<number>
    /** Item IDs of additional instances, by instance identifier. */
    instanceIds: Map<string, Set<number>>
  } = { dueAt: null, sources: new Set(), sonarrIds: new Set(), radarrIds: new Set(), instanceIds: new Map() }
  const schedule: { next: number | null; signature: string; pending: boolean } = {
    next: null,
    signature: '',
    pending: false,
  }

  const report = (values: Partial<ScanProgress>): void => {
    progress = { ...progress, ...values }
    liveChanged('status')
  }

  function emptyQueue(): void {
    queue.dueAt = null
    queue.sources.clear()
    queue.sonarrIds.clear()
    queue.radarrIds.clear()
    queue.instanceIds.clear()
    liveChanged('status')
  }

  function queueItem(instanceId: string, id: number): void {
    if (instanceId === 'sonarr') queue.sonarrIds.add(id)
    else if (instanceId === 'radarr') queue.radarrIds.add(id)
    else queue.instanceIds.set(instanceId, (queue.instanceIds.get(instanceId) || new Set<number>()).add(id))
  }

  function queueTrigger(): ScanTrigger {
    if (queue.sources.size > 1) return 'sonarr+radarr'
    return queue.sources.has('sonarr') ? 'sonarr' : queue.sources.has('radarr') ? 'radarr' : 'import'
  }

  function persistSchedule(): void {
    writeJsonAtomic(SCHEDULE_STATE_FILE, {
      signature: schedule.signature,
      next: schedule.next,
      pending: schedule.pending,
    })
  }

  function setNext(next: number | null): void {
    if (schedule.next === next) return
    schedule.next = next
    liveChanged('status')
  }

  function refreshSchedule(config: Config, now: number): void {
    const signature = JSON.stringify(config.scan_schedule)
    if (!config.scan_schedule.enabled) {
      // An idle disabled schedule writes nothing, so NAS drives can spin down.
      if (schedule.signature === signature && schedule.next === null && !schedule.pending) return
      schedule.signature = signature
      setNext(null)
      schedule.pending = false
      persistSchedule()
      return
    }
    if (schedule.signature !== signature || schedule.next === null) {
      schedule.signature = signature
      setNext(nextScheduledTime(config.scan_schedule, now))
      schedule.pending = false
      persistSchedule()
    }
  }

  async function runScheduled(config: Config, now: number, start: ScanStarter): Promise<void> {
    refreshSchedule(config, now)
    if (!config.scan_schedule.enabled) return
    const due = schedule.next !== null && now >= schedule.next
    if (due) {
      setNext(nextScheduledTime(config.scan_schedule, now))
      if (active || queue.dueAt !== null) schedule.pending = true
      persistSchedule()
    }
    if (!due && !schedule.pending) return
    if (active || queue.dueAt !== null) {
      if (due && active) log('INFO', 'Automatic scan due while another scan is running — queued one scan')
      return
    }
    schedule.pending = false
    persistSchedule()
    log('INFO', `Automatic scan triggered (${config.scan_schedule.mode} schedule)`)
    await start(config, 'scheduled', {})
  }

  async function runQueued(config: Config, now: number, start: ScanStarter): Promise<void> {
    if (queue.dueAt === null || now < queue.dueAt || active) return
    const scheduledPending = schedule.pending
    const trigger = scheduledPending ? 'scheduled' : queueTrigger()
    const scope: ScanScope = scheduledPending
      ? {}
      : {
          sonarrIds: [...queue.sonarrIds],
          radarrIds: [...queue.radarrIds],
          ...(queue.instanceIds.size
            ? { instances: Object.fromEntries([...queue.instanceIds].map(([id, ids]) => [id, [...ids]])) }
            : {}),
        }
    emptyQueue()
    schedule.pending = false
    if (scheduledPending) persistSchedule()
    log(
      'INFO',
      `Webhook debounce elapsed; starting ${scheduledPending ? 'full scheduled' : `incremental ${trigger}`} scan`,
    )
    await start(config, trigger, scope)
  }

  return {
    statusFields: () => ({
      running: active !== null,
      ...progress,
      next_check: schedule.next,
      webhook_scan: { queued: queue.dueAt !== null, due_at: queue.dueAt, sources: [...queue.sources] },
    }),
    scanning: () => active !== null,
    async idle() {
      for (;;) {
        if (active) return false
        const work = postScan
        await Promise.all([work.tags, work.notifications])
        // A whole scan may have run during the wait: its own status tags and notifications are waited for in turn.
        if (work === postScan && !active) return true
      }
    },
    async postScanSettled() {
      await Promise.all([postScan.tags, postScan.notifications])
    },
    admit(work) {
      if (active) return null
      const controller = new AbortController()
      active = controller
      liveChanged('status')
      const scan: AdmittedScan = {
        signal: controller.signal,
        before: { ...progress },
        report,
        previousPostScan: postScan,
        afterScan(work) {
          postScan = work
          postScanController = controller
          void Promise.all([work.tags, work.notifications]).finally(() => {
            if (postScanController === controller) postScanController = null
          })
        },
      }
      return (async () => {
        try {
          await work(scan)
        } finally {
          active = null
          liveChanged('status')
        }
      })()
    },
    cancel() {
      const controller = active ?? postScanController
      if (!controller || controller.signal.aborted) return false
      controller.abort()
      return true
    },
    startManual(config, scope, start) {
      if (active) return false
      emptyQueue()
      schedule.pending = false
      void start(config, 'manual', scope)
      return true
    },
    queueWebhook(source, eventType, targetId, now = seconds(), options = {}) {
      const normalizedEvent = String(eventType || '').toLowerCase()
      const id = Number(targetId)
      const wanted =
        ADD_EVENTS[source].has(normalizedEvent) ||
        (IMPORT_EVENTS[source].has(normalizedEvent) && options.known === true)
      if (!wanted || !Number.isInteger(id) || id <= 0) return { accepted: false, dueAt: queue.dueAt }
      queue.sources.add(source)
      queueItem(options.instanceId || source, id)
      queue.dueAt = now + WEBHOOK_DEBOUNCE_SECONDS
      liveChanged('status')
      const dueTime = new Date(queue.dueAt * 1000).toISOString()
      log(
        'INFO',
        `${source === 'sonarr' ? 'Sonarr' : 'Radarr'} ${String(eventType)} webhook queued an automatic scan for ${dueTime}`,
      )
      return { accepted: true, dueAt: queue.dueAt }
    },
    queueImport(instance, itemId, now = seconds()) {
      if (!Number.isInteger(itemId) || itemId <= 0) return
      queueItem(instance.id, itemId)
      // An import check never postpones a scan that is already due.
      if (queue.dueAt === null) queue.dueAt = now + WEBHOOK_DEBOUNCE_SECONDS
      liveChanged('status')
    },
    async runDue(config, now = seconds(), start) {
      await runScheduled(config, now, start)
      await runQueued(config, now, start)
    },
    scheduleChanged(config, now = seconds()) {
      refreshSchedule(config, now)
    },
    restoreSchedule(config, now = seconds()) {
      try {
        const stored = JSON.parse(readFileSync(SCHEDULE_STATE_FILE, 'utf8'))
        if (typeof stored.signature === 'string' && (stored.next === null || Number.isFinite(stored.next))) {
          schedule.signature = stored.signature
          setNext(stored.next)
          schedule.pending = stored.pending === true
        }
      } catch {
        /* A missing or damaged state file starts a fresh schedule. */
      }
      if (!config) return
      refreshSchedule(config, now)
      if (config.scan_schedule.missed_run !== 'skip') return
      if (schedule.pending) {
        schedule.pending = false
        persistSchedule()
      }
      if (schedule.next === null || schedule.next > now) return
      setNext(nextScheduledTime(config.scan_schedule, now))
      persistSchedule()
    },
    clearProgress() {
      report({ progress: 0, total: 0, message: 'Idle', error: null })
    },
  }
}

let current: ScanCoordinator | undefined

/** The scan coordinator in use: the server's, or the one created last. */
export function scanCoordinator(): ScanCoordinator {
  current ??= buildScanCoordinator()
  return current
}

/**
 * Creates a fresh scan coordinator, as a new process has: idle, with an empty queue and no schedule until it is
 * restored or changed. It is put in use in place of the previous one.
 */
export function createScanCoordinator(): ScanCoordinator {
  current = buildScanCoordinator()
  return current
}
