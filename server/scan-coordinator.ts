import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { errorMessage } from '../shared/errors.js'
import { nextScanTime } from '../shared/scan-schedule.js'
import { arrInstances, libraryConnected, type ArrInstance } from '../shared/arr-instances.js'
import type { ArrSource, ArrWebhookEvent } from './arr-webhook-events.js'
import type { Status } from '../shared/contracts.js'
import { libraryCredentialsProblem } from './config.js'
import { isScopedScan } from './library.js'
import { updateInstalling } from './lifecycle.js'
import { liveChanged } from './live-changes.js'
import { log } from './logging.js'
import { DATA_DIR } from './paths.js'
import { writeJsonAtomic } from './persistence.js'
import { runRevision } from './run-revision.js'
import type { Config, ScanSchedule, ScanScope, ScanState, ScanTrigger } from './types.js'

const WEBHOOK_DEBOUNCE_SECONDS = 10
const SCHEDULE_STATE_FILE = resolve(DATA_DIR, 'scan_schedule_state.json')

export function nextScheduledTime(schedule: ScanSchedule, after: number): number | null {
  const next = nextScanTime(schedule, after * 1000)
  return next === null ? null : next / 1000
}

/** A library whose key cannot be read right now is not disconnected, so its next and pending runs are kept. */
function hasLibrary(config: Config): boolean {
  return (
    libraryConnected(config) || (arrInstances(config).some(({ url }) => url) && libraryCredentialsProblem() !== null)
  )
}

function scheduleActive(config: Config): boolean {
  return config.scan_schedule.enabled && hasLibrary(config)
}

export type ScanProgress = Omit<ScanState, 'running'>

export interface PostScanWork {
  arrWrites: Promise<void>
  notifications: Promise<void>
}

export interface AdmittedScan {
  readonly signal: AbortSignal
  readonly before: ScanProgress
  readonly report: (values: Partial<ScanProgress>) => void
  readonly previousPostScan: PostScanWork
  afterScan(work: PostScanWork): void
}

export type ScanStarter = (config: Config, trigger: ScanTrigger, scope: ScanScope) => Promise<void>

export type ScanStatus = ScanState & Pick<Status, 'next_check' | 'scan_revision' | 'webhook_scan'>

/**
 * `scanning`: a scan holds the lock, so what it reads must not change. `idle`: no scan runs and no scan's Sonarr and
 * Radarr writes or notifications are in flight. A full manual scan empties the queue and drops a pending scheduled scan,
 * a manual scan of one title leaves both; an import never postpones a scan already due.
 */
export interface ScanCoordinator {
  statusFields(): ScanStatus
  scanning(): boolean
  idle(): Promise<boolean>
  postScanSettled(): Promise<void>
  admit(work: (scan: AdmittedScan) => Promise<void>): Promise<void> | null
  cancel(): boolean
  startManual(config: Config, scope: ScanScope, start: ScanStarter): boolean
  queueWebhook(
    event: ArrWebhookEvent,
    targetId?: unknown,
    now?: number,
    options?: { instanceId?: string; known?: boolean },
  ): { accepted: boolean; dueAt: number | null }
  queueImport(instance: Pick<ArrInstance, 'id'>, itemId: number, now?: number): void
  runDue(readConfig: () => Config, start: ScanStarter, now?: number): Promise<void>
  scheduleChanged(config: Config, now?: number): void
  restoreSchedule(config: Config | null, now?: number): void
  saveQueue(): void
  clearProgress(): void
}

interface SavedQueue {
  sources: ArrSource[]
  titles: { instance: string; ids: number[] }[]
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
  const admissions = runRevision(() => liveChanged('status'))
  let postScan: PostScanWork = { arrWrites: Promise.resolve(), notifications: Promise.resolve() }
  let postScanController: AbortController | null = null

  const queue: {
    dueAt: number | null
    sources: Set<ArrSource>
    sonarrIds: Set<number>
    radarrIds: Set<number>
    instanceIds: Map<string, Set<number>>
  } = { dueAt: null, sources: new Set(), sonarrIds: new Set(), radarrIds: new Set(), instanceIds: new Map() }
  const schedule: {
    next: number | null
    workedOut: boolean
    signature: string
    pending: boolean
    repeat: boolean
    running: boolean
  } = {
    next: null,
    workedOut: false,
    signature: '',
    pending: false,
    repeat: false,
    running: false,
  }
  let savedQueue: SavedQueue | null = null
  let scheduleUnsaved = false

  const held = (): boolean => active !== null || updateInstalling()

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
    if (savedQueue) {
      savedQueue = null
      persistSchedule()
    }
    liveChanged('status')
  }

  function queueItem(instanceId: string, id: number): void {
    if (instanceId === 'sonarr') queue.sonarrIds.add(id)
    else if (instanceId === 'radarr') queue.radarrIds.add(id)
    else queue.instanceIds.set(instanceId, (queue.instanceIds.get(instanceId) || new Set<number>()).add(id))
  }

  function restoreQueue(saved: SavedQueue, now: number): void {
    for (const source of saved.sources) queue.sources.add(source)
    for (const { instance, ids } of saved.titles) for (const id of ids) queueItem(instance, id)
    queue.dueAt = now
    savedQueue = saved
    liveChanged('status')
  }

  function queueTrigger(): ScanTrigger {
    if (queue.sources.size > 1) return 'sonarr+radarr'
    return queue.sources.has('sonarr') ? 'sonarr' : queue.sources.has('radarr') ? 'radarr' : 'import'
  }

  /** A failed write never stops the scan it belongs to: it is logged once and repeated on the next tick. */
  function persistSchedule(): void {
    try {
      writeJsonAtomic(SCHEDULE_STATE_FILE, {
        signature: schedule.signature,
        next: schedule.next,
        pending: schedule.pending,
        ...(schedule.running ? { running: true } : {}),
        ...(savedQueue ? { queued: savedQueue } : {}),
      })
      scheduleUnsaved = false
    } catch (error) {
      if (!scheduleUnsaved) log('WARNING', `Could not save the scan schedule, trying again: ${errorMessage(error)}`)
      scheduleUnsaved = true
    }
  }

  function dropPending(): void {
    schedule.pending = false
    schedule.repeat = false
  }

  function setNext(next: number | null): void {
    if (schedule.next === next) return
    schedule.next = next
    liveChanged('status')
  }

  function workOutNext(config: Config, now: number): void {
    setNext(nextScheduledTime(config.scan_schedule, now))
    schedule.workedOut = true
  }

  function refreshSchedule(config: Config, now: number): void {
    const signature = JSON.stringify(config.scan_schedule)
    if (!scheduleActive(config)) {
      // Reconnecting a library leaves the signature as it was, so the next run must be worked out again.
      schedule.workedOut = false
      const signatureToSave = hasLibrary(config) && schedule.signature !== signature
      // An idle inactive schedule writes nothing, so NAS drives can spin down.
      if (!signatureToSave && schedule.next === null && !schedule.pending) return
      schedule.signature = signature
      setNext(null)
      dropPending()
      persistSchedule()
      return
    }
    const edited = schedule.signature !== signature
    // 3.5.3 and older could save no next time for a schedule that has one, so a restored one is worked out again once.
    if (!edited && (schedule.next !== null || schedule.workedOut)) return
    schedule.signature = signature
    workOutNext(config, now)
    if (edited) dropPending()
    persistSchedule()
  }

  async function startScheduled(config: Config, start: ScanStarter): Promise<void> {
    // The scan a restart repeats is not marked as running, so a scan that takes the process down is repeated once and
    // not at every start.
    schedule.running = !schedule.repeat
    dropPending()
    persistSchedule()
    try {
      await start(config, 'scheduled', {})
    } finally {
      if (schedule.running) {
        schedule.running = false
        persistSchedule()
      }
    }
  }

  async function runScheduled(config: Config, now: number, start: ScanStarter): Promise<void> {
    refreshSchedule(config, now)
    if (!scheduleActive(config)) return
    const due = schedule.next !== null && now >= schedule.next
    const busy = held() || queue.dueAt !== null
    if (due) {
      workOutNext(config, now)
      if (busy) {
        schedule.pending = true
        persistSchedule()
      }
    }
    if (!due && !schedule.pending) return
    if (busy) {
      if (due && held())
        log(
          'INFO',
          `Automatic scan due while ${active ? 'another scan is running' : 'an update installs'} — queued one scan`,
        )
      return
    }
    log('INFO', `Automatic scan triggered (${config.scan_schedule.mode} schedule)`)
    await startScheduled(config, start)
  }

  async function runQueued(config: Config, now: number, start: ScanStarter): Promise<void> {
    if (queue.dueAt === null || now < queue.dueAt || held()) return
    if (schedule.pending) {
      emptyQueue()
      log('INFO', 'Webhook debounce elapsed; starting full scheduled scan')
      await startScheduled(config, start)
      return
    }
    const trigger = queueTrigger()
    const scope: ScanScope = {
      sonarrIds: [...queue.sonarrIds],
      radarrIds: [...queue.radarrIds],
      ...(queue.instanceIds.size
        ? { instances: Object.fromEntries([...queue.instanceIds].map(([id, ids]) => [id, [...ids]])) }
        : {}),
    }
    emptyQueue()
    log('INFO', `Webhook debounce elapsed; starting incremental ${trigger} scan`)
    await start(config, trigger, scope)
  }

  return {
    statusFields: () => ({
      running: active !== null,
      ...progress,
      scan_revision: admissions.current(),
      next_check: schedule.next,
      webhook_scan: { queued: queue.dueAt !== null, due_at: queue.dueAt, sources: [...queue.sources] },
    }),
    scanning: () => active !== null,
    async idle() {
      for (;;) {
        if (active) return false
        const work = postScan
        await Promise.all([work.arrWrites, work.notifications])
        if (work === postScan && !active) return true
      }
    },
    async postScanSettled() {
      await Promise.all([postScan.arrWrites, postScan.notifications])
    },
    admit(work) {
      if (held()) return null
      const controller = new AbortController()
      active = controller
      admissions.bump()
      const scan: AdmittedScan = {
        signal: controller.signal,
        before: { ...progress },
        report,
        previousPostScan: postScan,
        afterScan(work) {
          postScan = work
          postScanController = controller
          void Promise.all([work.arrWrites, work.notifications]).finally(() => {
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
      if (held()) return false
      if (!isScopedScan(scope)) {
        emptyQueue()
        if (schedule.pending) {
          dropPending()
          persistSchedule()
        }
      }
      void start(config, 'manual', scope)
      return true
    },
    queueWebhook(event, targetId, now = seconds(), options = {}) {
      const { source } = event
      const id = Number(targetId)
      const wanted = event.kind === 'add' || (event.kind === 'import' && options.known === true)
      if (!wanted || !Number.isInteger(id) || id <= 0) return { accepted: false, dueAt: queue.dueAt }
      queue.sources.add(source)
      queueItem(options.instanceId || source, id)
      queue.dueAt = now + WEBHOOK_DEBOUNCE_SECONDS
      liveChanged('status')
      const dueTime = new Date(queue.dueAt * 1000).toISOString()
      log(
        'INFO',
        `${source === 'sonarr' ? 'Sonarr' : 'Radarr'} ${event.name} webhook queued an automatic scan for ${dueTime}`,
      )
      return { accepted: true, dueAt: queue.dueAt }
    },
    queueImport(instance, itemId, now = seconds()) {
      if (!Number.isInteger(itemId) || itemId <= 0) return
      queueItem(instance.id, itemId)
      if (queue.dueAt === null) queue.dueAt = now + WEBHOOK_DEBOUNCE_SECONDS
      liveChanged('status')
    },
    async runDue(readConfig, start, now) {
      if (scheduleUnsaved) persistSchedule()
      await runScheduled(readConfig(), now ?? seconds(), start)
      await runQueued(readConfig(), now ?? seconds(), start)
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
          schedule.repeat = stored.running === true
          schedule.pending = stored.pending === true || schedule.repeat
        }
        if (stored.queued) restoreQueue(stored.queued, now)
      } catch {
        /* A missing or damaged state file starts a fresh schedule. */
      }
      if (!config) return
      refreshSchedule(config, now)
      if (config.scan_schedule.missed_run !== 'skip') return
      if (schedule.pending) {
        dropPending()
        persistSchedule()
      }
      if (schedule.next === null || schedule.next > now) return
      workOutNext(config, now)
      persistSchedule()
    },
    saveQueue() {
      if (queue.dueAt === null) return
      const titles = [['sonarr', queue.sonarrIds], ['radarr', queue.radarrIds], ...queue.instanceIds] as const
      savedQueue = {
        sources: [...queue.sources],
        titles: titles.map(([instance, ids]) => ({ instance, ids: [...ids] })),
      }
      persistSchedule()
    },
    clearProgress() {
      report({ ...IDLE })
    },
  }
}

let current: ScanCoordinator | undefined

export function scanCoordinator(): ScanCoordinator {
  current ??= buildScanCoordinator()
  return current
}

export function createScanCoordinator(): ScanCoordinator {
  current = buildScanCoordinator()
  return current
}
