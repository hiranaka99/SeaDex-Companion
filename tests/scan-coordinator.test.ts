import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { arrWebhookEvent } from '../server/arr-webhook-events.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { onLiveChange } from '../server/live-changes.js'
import { endInstallHold, holdForInstall } from '../server/lifecycle.js'
import { onLogLine } from '../server/logging.js'
import { DATA_DIR } from '../server/paths.js'
import { createScanCoordinator, type ScanCoordinator } from '../server/scan-coordinator.js'
import type { Config, ScanScope, ScanTrigger } from '../server/types.js'

const SCHEDULE_FILE = join(DATA_DIR, 'scan_schedule_state.json')

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

async function statusEvents(act: () => unknown): Promise<number> {
  let events = 0
  const stop = onLiveChange('status', () => {
    events += 1
  })
  try {
    await act()
  } finally {
    stop()
  }
  return events
}

function holdScan(coordinator: ScanCoordinator) {
  const gate = deferred()
  const finished = coordinator.admit(async () => gate.promise)
  assert.ok(finished, 'the scan is admitted')
  return {
    finished,
    finish: async () => {
      gate.resolve()
      await finished
    },
  }
}

test('one scan is admitted at a time, and the status reports it running until it settles', async () => {
  const coordinator = createScanCoordinator()
  assert.equal(coordinator.statusFields().running, false)
  const scan = holdScan(coordinator)
  assert.equal(coordinator.statusFields().running, true)
  assert.equal(coordinator.scanning(), true)
  assert.equal(
    coordinator.admit(async () => assert.fail('a second scan never runs')),
    null,
  )
  await scan.finish()
  assert.equal(coordinator.statusFields().running, false)
  assert.equal(coordinator.scanning(), false)
  assert.ok(
    coordinator.admit(async () => {}),
    'the next scan is admitted once the last one settled',
  )
})

test('a scan that fails still releases the lock', async () => {
  const coordinator = createScanCoordinator()
  await assert.rejects(
    coordinator.admit(async () => Promise.reject(new Error('broken')))!,
    /broken/,
  )
  assert.equal(coordinator.scanning(), false)
})

test('admitting a scan, each report it makes and its release each send one status event', async () => {
  const coordinator = createScanCoordinator()
  const gate = deferred()
  let report!: (values: { progress: number; message: string }) => void
  let finished!: Promise<void>
  assert.equal(
    await statusEvents(() => {
      finished = coordinator.admit(async scan => {
        report = values => scan.report(values)
        await gate.promise
      })!
    }),
    1,
  )
  assert.equal(await statusEvents(() => report({ progress: 2, message: 'Resolving: Frieren' })), 1)
  assert.equal(coordinator.statusFields().progress, 2)
  assert.equal(coordinator.statusFields().message, 'Resolving: Frieren')
  assert.equal(
    await statusEvents(async () => {
      gate.resolve()
      await finished
    }),
    1,
  )
  assert.equal(coordinator.statusFields().message, 'Resolving: Frieren', 'the last report stays shown after the scan')
})

test('cancelling aborts the running scan, and is refused when no scan runs', async () => {
  const coordinator = createScanCoordinator()
  assert.equal(coordinator.cancel(), false, 'nothing to cancel')
  let signal!: AbortSignal
  const gate = deferred()
  const finished = coordinator.admit(async scan => {
    signal = scan.signal
    await gate.promise
  })!
  assert.equal(coordinator.cancel(), true)
  assert.equal(signal.aborted, true)
  assert.equal(coordinator.cancel(), false, 'a scan is cancelled once')
  gate.resolve()
  await finished
  assert.equal(coordinator.cancel(), false)
})

test("a scan's post-scan work stays cancellable after it unlocks, until that work is done", async () => {
  const coordinator = createScanCoordinator()
  const tags = deferred()
  let signal!: AbortSignal
  await coordinator.admit(async scan => {
    signal = scan.signal
    scan.afterScan({ arrWrites: tags.promise, notifications: Promise.resolve() })
  })
  assert.equal(coordinator.scanning(), false)
  assert.equal(coordinator.cancel(), true, 'the status tags can still be cancelled')
  assert.equal(signal.aborted, true)
  tags.resolve()
  await coordinator.postScanSettled()
  assert.equal(coordinator.cancel(), false, 'nothing is left to cancel')
})

test('clearing scanned data leaves the status as it is before any scan', async () => {
  const coordinator = createScanCoordinator()
  const before = coordinator.statusFields()
  await coordinator.admit(async scan =>
    scan.report({
      progress: 3,
      total: 9,
      message: 'Scan cancelled',
      error: 'Radarr: HTTP 502',
      cancelled: true,
      trigger: 'manual',
      source_errors: { Sonarr: 'HTTP 400' },
    }),
  )
  coordinator.clearProgress()
  assert.deepEqual(coordinator.statusFields(), { ...before, scan_revision: coordinator.statusFields().scan_revision })
})

test("the next scan is handed the last scan's post-scan work to wait for", async () => {
  const coordinator = createScanCoordinator()
  const work = { arrWrites: deferred().promise, notifications: deferred().promise }
  await coordinator.admit(async scan => scan.afterScan(work))
  await coordinator.admit(async scan => {
    assert.equal(scan.previousPostScan.arrWrites, work.arrWrites)
    assert.equal(scan.previousPostScan.notifications, work.notifications)
  })
})

test('the scans are idle once no scan runs and the last post-scan work is done', async () => {
  const coordinator = createScanCoordinator()
  assert.equal(await coordinator.idle(), true)
  const scan = holdScan(coordinator)
  assert.equal(await coordinator.idle(), false, 'a running scan is busy')
  await scan.finish()

  const notifications = deferred()
  await coordinator.admit(async admitted =>
    admitted.afterScan({ arrWrites: Promise.resolve(), notifications: notifications.promise }),
  )
  let idle: boolean | undefined
  const answer = coordinator.idle().then(value => {
    idle = value
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(idle, undefined, 'the notifications are still being sent')
  notifications.resolve()
  await answer
  assert.equal(idle, true)
})

test('the scans are not idle when a scan starts while the last post-scan work finishes', async () => {
  const coordinator = createScanCoordinator()
  const tags = deferred()
  await coordinator.admit(async scan => scan.afterScan({ arrWrites: tags.promise, notifications: Promise.resolve() }))
  const answer = coordinator.idle()
  const next = holdScan(coordinator)
  tags.resolve()
  assert.equal(await answer, false)
  await next.finish()
})

test('a whole scan run during the wait is waited for in turn', async () => {
  const coordinator = createScanCoordinator()
  const first = deferred()
  const second = deferred()
  await coordinator.admit(async scan => scan.afterScan({ arrWrites: first.promise, notifications: Promise.resolve() }))
  let idle: boolean | undefined
  const answer = coordinator.idle().then(value => {
    idle = value
  })
  await coordinator.admit(async scan => scan.afterScan({ arrWrites: second.promise, notifications: Promise.resolve() }))
  first.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(idle, undefined, "the second scan's status tags are still being written")
  second.resolve()
  await answer
  assert.equal(idle, true)
})

function freshCoordinator(): ScanCoordinator {
  rmSync(SCHEDULE_FILE, { force: true })
  return createScanCoordinator()
}

const savedSchedule = () => JSON.parse(readFileSync(SCHEDULE_FILE, 'utf8'))

function recordStarts() {
  const calls: Array<{ trigger: ScanTrigger; scope: ScanScope }> = []
  return {
    calls,
    start: async (_config: Config, trigger: ScanTrigger, scope: ScanScope = {}) => {
      calls.push({ trigger, scope })
    },
  }
}

const neverScan = async () => assert.fail('No scan is due')

const SONARR = { sonarr_url: 'http://sonarr', sonarr_key: 'sonarr-key' }
const RADARR = { radarr_url: 'http://radarr', radarr_key: 'radarr-key' }

const withSchedule = (schedule: Partial<Config['scan_schedule']>, library: Partial<Config> = SONARR): Config => ({
  ...DEFAULT_CONFIG,
  ...library,
  scan_schedule: { ...DEFAULT_CONFIG.scan_schedule, ...schedule },
})

test('webhooks queue only new titles, and imports only of titles the results know', () => {
  const coordinator = freshCoordinator()
  assert.deepEqual(coordinator.queueWebhook(arrWebhookEvent('sonarr', 'Download'), 10, 1_000), {
    accepted: false,
    dueAt: null,
  })
  assert.equal(coordinator.queueWebhook(arrWebhookEvent('radarr', 'Grab'), 21, 1_000, { known: true }).accepted, false)
  assert.equal(
    coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 0, 1_000).accepted,
    false,
    'an invalid ID is ignored',
  )
  assert.equal(coordinator.statusFields().webhook_scan.queued, false)
  assert.deepEqual(coordinator.queueWebhook(arrWebhookEvent('sonarr', 'Download'), 10, 1_000, { known: true }), {
    accepted: true,
    dueAt: 1_010,
  })
  assert.equal(coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 11, 1_000).accepted, true)
})

test('queued webhooks debounce into one scan of their titles, named after their sources', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 1_000)
  coordinator.queueWebhook(arrWebhookEvent('radarr', 'MovieAdded'), 20, 1_003)
  assert.deepEqual(coordinator.statusFields().webhook_scan, {
    queued: true,
    due_at: 1_013,
    sources: ['sonarr', 'radarr'],
  })
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_012)
  assert.deepEqual(calls, [], 'each webhook restarts the debounce')
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_013)
  assert.deepEqual(calls, [{ trigger: 'sonarr+radarr', scope: { sonarrIds: [10], radarrIds: [20] } }])
  assert.deepEqual(coordinator.statusFields().webhook_scan, { queued: false, due_at: null, sources: [] })
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_100)
  assert.equal(calls.length, 1, 'the queue is emptied by the scan it started')
})

test('webhook and import scans address the instance they came from', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'Download'), 10, 1_000, { known: true })
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 11, 1_001, { instanceId: 'uhd4k' })
  coordinator.queueWebhook(arrWebhookEvent('radarr', 'Download'), 20, 1_002, { instanceId: 'films2', known: true })
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_020)
  assert.deepEqual(calls, [
    { trigger: 'sonarr+radarr', scope: { sonarrIds: [10], radarrIds: [], instances: { uhd4k: [11], films2: [20] } } },
  ])
})

test('an import follow-through rescan never postpones a scan already due, and is named after imports', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueImport({ id: 'uhd4k' }, 12, 2_000)
  coordinator.queueImport({ id: 'sonarr' }, 13, 2_005)
  coordinator.queueImport({ id: 'sonarr' }, -1, 2_005)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 2_009)
  assert.deepEqual(calls, [])
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 2_010)
  assert.deepEqual(calls, [
    { trigger: 'import', scope: { sonarrIds: [13], radarrIds: [], instances: { uhd4k: [12] } } },
  ])
})

test('a queued scan waits while another scan runs', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 1_000)
  const scan = holdScan(coordinator)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_020)
  assert.deepEqual(calls, [])
  await scan.finish()
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_025)
  assert.deepEqual(calls, [{ trigger: 'sonarr', scope: { sonarrIds: [10], radarrIds: [] } }])
})

test('a scheduled scan due while another scan runs is queued once, and runs once the scan is done', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  assert.equal(coordinator.statusFields().next_check, 2_800)
  const scan = holdScan(coordinator)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => config, start, 2_800)
  await coordinator.runDue(() => config, start, 2_900)
  assert.deepEqual(calls, [])
  assert.equal(savedSchedule().pending, true)
  assert.equal(coordinator.statusFields().next_check, 2_800 + 30 * 60, 'the schedule moves on')
  await scan.finish()
  await coordinator.runDue(() => config, start, 3_000)
  await coordinator.runDue(() => config, start, 3_005)
  assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
  assert.equal(savedSchedule().pending, false)
})

test('a webhook that comes due during a scheduled scan starts as soon as that scan ends, on the same tick', async t => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  t.mock.timers.enable({ apis: ['Date'], now: 2_800_000 })
  const calls: { trigger: ScanTrigger; scope: ScanScope }[] = []
  const start = async (_config: Config, trigger: ScanTrigger, scope: ScanScope) => {
    calls.push({ trigger, scope })
    if (trigger !== 'scheduled') return
    coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_860)
    t.mock.timers.setTime(3_400_000)
  }
  await coordinator.runDue(() => config, start)
  assert.deepEqual(calls, [
    { trigger: 'scheduled', scope: {} },
    { trigger: 'sonarr', scope: { sonarrIds: [10], radarrIds: [] } },
  ])
})

test('a queued scan that starts once a scheduled scan ends reads the configuration again', async t => {
  const coordinator = freshCoordinator()
  const saved = withSchedule({ interval_minutes: 30 })
  const edited: Config = { ...saved, sonarr_url: 'http://sonarr-moved' }
  let config = saved
  coordinator.scheduleChanged(saved, 1_000)
  t.mock.timers.enable({ apis: ['Date'], now: 2_800_000 })
  const started: Config[] = []
  const start = async (given: Config, trigger: ScanTrigger) => {
    started.push(given)
    if (trigger !== 'scheduled') return
    coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_860)
    t.mock.timers.setTime(3_400_000)
    config = edited
  }
  await coordinator.runDue(() => config, start)
  assert.equal(started.length, 2)
  assert.equal(started[0], saved)
  assert.equal(started[1], edited, 'The queued scan runs with the settings saved during the scheduled scan')
})

test('a scheduled scan due while webhooks are queued takes their place as one full scheduled scan', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_795)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => config, start, 2_800)
  assert.deepEqual(calls, [], 'the scheduled run waits behind the queued webhook')
  assert.equal(savedSchedule().pending, true)
  await coordinator.runDue(() => config, start, 2_805)
  assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
  assert.equal(savedSchedule().pending, false)
  assert.equal(coordinator.statusFields().webhook_scan.queued, false)
  await coordinator.runDue(() => config, start, 2_900)
  assert.equal(calls.length, 1, 'the webhook was absorbed by the scheduled scan')
})

test('a full manual scan empties the queue and drops a queued scheduled scan', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_795)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => config, neverScan, 2_800)
  assert.equal(coordinator.startManual(config, {}, start), true)
  assert.deepEqual(calls, [{ trigger: 'manual', scope: {} }])
  assert.equal(coordinator.statusFields().webhook_scan.queued, false)
  await coordinator.runDue(() => config, neverScan, 2_900)
})

test('a manual scan of one title leaves the queue waiting', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 1_000)
  const { calls, start } = recordStarts()
  assert.equal(coordinator.startManual(DEFAULT_CONFIG, { sonarrIds: [3] }, start), true)
  assert.equal(coordinator.statusFields().webhook_scan.queued, true)
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_010)
  assert.deepEqual(calls, [
    { trigger: 'manual', scope: { sonarrIds: [3] } },
    { trigger: 'sonarr', scope: { sonarrIds: [10], radarrIds: [] } },
  ])
})

test('a manual scan of one title leaves a queued scheduled scan waiting, also across a restart', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => config, neverScan, 2_800)
  await scan.finish()
  const { calls, start } = recordStarts()
  assert.equal(coordinator.startManual(config, { radarrIds: [4] }, start), true)
  assert.equal(savedSchedule().pending, true)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_810)
  await restarted.runDue(() => config, start, 2_810)
  assert.deepEqual(calls, [
    { trigger: 'manual', scope: { radarrIds: [4] } },
    { trigger: 'scheduled', scope: {} },
  ])
})

test('a manual scan is refused while a scan runs, and leaves the queue as it was', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 1_000)
  const scan = holdScan(coordinator)
  assert.equal(coordinator.startManual(DEFAULT_CONFIG, {}, neverScan), false)
  assert.equal(coordinator.statusFields().webhook_scan.queued, true)
  await scan.finish()
})

test('queue and schedule changes each send a status event', async () => {
  const coordinator = freshCoordinator()
  assert.equal(await statusEvents(() => coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 1_000)), 1)
  assert.equal(await statusEvents(() => coordinator.queueWebhook(arrWebhookEvent('sonarr', 'Grab'), 10, 1_000)), 0)
  assert.equal(await statusEvents(() => coordinator.queueImport({ id: 'sonarr' }, 7, 1_001)), 1)
  assert.equal(await statusEvents(() => coordinator.scheduleChanged(withSchedule({ interval_minutes: 30 }), 1_000)), 1)
  assert.equal(await statusEvents(() => coordinator.scheduleChanged(withSchedule({ interval_minutes: 30 }), 1_000)), 0)
})

test('a queued scheduled scan survives a restart', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => config, neverScan, 2_800)
  await scan.finish()
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_810)
  assert.equal(restarted.statusFields().next_check, 2_800 + 30 * 60)
  const { calls, start } = recordStarts()
  await restarted.runDue(() => config, start, 2_810)
  assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
})

test('manual, scheduled and webhook scans wait while an update installs, and run once the install failed', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  holdForInstall()
  try {
    assert.equal(coordinator.startManual(config, {}, neverScan), false)
    await coordinator.runDue(() => config, neverScan, 2_800)
    coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_800)
    await coordinator.runDue(() => config, neverScan, 2_900)
  } finally {
    endInstallHold()
  }
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => config, start, 2_900)
  assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }], 'One full scan covers both')
})

test('webhook and import scans still queued at a restart run once, also when the first start after it fails', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('radarr', 'MovieAdded'), 21, 1_000)
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 1_000)
  coordinator.queueImport({ id: 'abc' }, 3, 1_000)
  coordinator.saveQueue()
  const config = withSchedule({ enabled: false, missed_run: 'skip' })
  createScanCoordinator().restoreSchedule(config, 1_003)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 1_005)
  assert.deepEqual(restarted.statusFields().webhook_scan.sources, ['radarr', 'sonarr'])
  const { calls, start } = recordStarts()
  await restarted.runDue(() => config, start, 1_005)
  assert.deepEqual(calls, [
    { trigger: 'sonarr+radarr', scope: { sonarrIds: [10], radarrIds: [21], instances: { abc: [3] } } },
  ])
  const again = createScanCoordinator()
  again.restoreSchedule(config, 1_010)
  await again.runDue(() => config, neverScan, 1_010)
})

test('a scheduled scan a manual scan dropped stays dropped after a restart', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => config, neverScan, 2_800)
  await scan.finish()
  const { calls, start } = recordStarts()
  assert.equal(coordinator.startManual(config, {}, start), true)
  assert.deepEqual(calls, [{ trigger: 'manual', scope: {} }])
  assert.equal(savedSchedule().pending, false)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_810)
  await restarted.runDue(() => config, neverScan, 2_810)
})

function unfinishedScans() {
  const triggers: ScanTrigger[] = []
  return {
    triggers,
    start: (_config: Config, trigger: ScanTrigger) => {
      triggers.push(trigger)
      return new Promise<void>(() => {})
    },
  }
}

function interruptScheduledScan(config: Config, now: number): void {
  const coordinator = freshCoordinator()
  coordinator.scheduleChanged(config, 1_000)
  void coordinator.runDue(() => config, unfinishedScans().start, now)
  assert.equal(savedSchedule().running, true, 'The file says a scheduled scan is under way')
}

test('a scheduled scan a restart interrupted runs again once', async () => {
  const config = withSchedule({ interval_minutes: 30 })
  interruptScheduledScan(config, 2_800)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_810)
  assert.equal(restarted.statusFields().next_check, 2_800 + 30 * 60)
  const repeated = unfinishedScans()
  void restarted.runDue(() => config, repeated.start, 2_810)
  assert.deepEqual(repeated.triggers, ['scheduled'])
  assert.deepEqual(
    savedSchedule(),
    { signature: JSON.stringify(config.scan_schedule), next: 2_800 + 30 * 60, pending: false },
    'The repeated scan is not marked, so interrupting it too repeats nothing',
  )
  const again = createScanCoordinator()
  again.restoreSchedule(config, 2_820)
  await again.runDue(() => config, neverScan, 2_820)
})

test('a scheduled scan that finished or failed is not repeated by a restart', async () => {
  const config = withSchedule({ interval_minutes: 30 })
  const failing = () => Promise.reject(new Error('The scan failed'))
  for (const start of [recordStarts().start, failing]) {
    const coordinator = freshCoordinator()
    coordinator.scheduleChanged(config, 1_000)
    await coordinator.runDue(() => config, start, 2_800).catch(() => {})
    assert.equal(savedSchedule().running, undefined)
    const restarted = createScanCoordinator()
    restarted.restoreSchedule(config, 2_810)
    await restarted.runDue(() => config, neverScan, 2_810)
  }
})

test('a restart skips a scheduled scan it interrupted when the schedule says so', async () => {
  const config = withSchedule({ interval_minutes: 30, missed_run: 'skip' })
  interruptScheduledScan(config, 2_800)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_810)
  assert.equal(savedSchedule().running, undefined)
  await restarted.runDue(() => config, neverScan, 2_810)
})

function refuseScheduleWrites(): () => void {
  mkdirSync(`${SCHEDULE_FILE}.tmp`)
  return () => rmSync(`${SCHEDULE_FILE}.tmp`, { recursive: true, force: true })
}

test('a scheduled scan still runs when its schedule cannot be saved, and the queue is read in the same tick', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  const saved = savedSchedule()
  const warnings: string[] = []
  const stopListening = onLogLine(({ line }) => {
    if (line.includes('Could not save the scan schedule')) warnings.push(line)
  })
  const allowWrites = refuseScheduleWrites()
  const calls: ScanTrigger[] = []
  try {
    await coordinator.runDue(
      () => config,
      async (_config, trigger) => {
        calls.push(trigger)
        if (trigger === 'scheduled') coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_000)
      },
      2_800,
    )
    assert.deepEqual(calls, ['scheduled', 'sonarr'])
    assert.deepEqual(savedSchedule(), saved, 'The file keeps what was last written')
    await coordinator.runDue(() => config, neverScan, 2_805)
    assert.equal(warnings.length, 1, 'The failure is logged once, not at every tick')
    assert.match(warnings[0], /\[WARNING\]/)
  } finally {
    allowWrites()
    stopListening()
  }
  await coordinator.runDue(() => config, neverScan, 2_810)
  assert.deepEqual(
    savedSchedule(),
    { signature: JSON.stringify(config.scan_schedule), next: 2_800 + 30 * 60, pending: false },
    'The next tick writes the schedule once the disk takes it',
  )
})

test('a scheduled scan whose end cannot be saved is not repeated by a restart once a later tick saves it', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  let allowWrites = () => {}
  try {
    await coordinator.runDue(
      () => config,
      async () => {
        assert.equal(savedSchedule().running, true)
        allowWrites = refuseScheduleWrites()
      },
      2_800,
    )
    assert.equal(savedSchedule().running, true, 'The file still names the scan that ended')
  } finally {
    allowWrites()
  }
  await coordinator.runDue(() => config, neverScan, 2_805)
  assert.equal(savedSchedule().running, undefined)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_810)
  await restarted.runDue(() => config, neverScan, 2_810)
})

test('settings whose schedule cannot be saved are still taken, and the schedule is saved later', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  const allowWrites = refuseScheduleWrites()
  try {
    coordinator.scheduleChanged(config, 1_000)
    assert.equal(coordinator.statusFields().next_check, 2_800)
    assert.equal(existsSync(SCHEDULE_FILE), false)
  } finally {
    allowWrites()
  }
  await coordinator.runDue(() => config, neverScan, 1_005)
  assert.equal(savedSchedule().next, 2_800)
})

test('a manual scan with no scheduled scan pending leaves the schedule file alone', () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  rmSync(SCHEDULE_FILE)
  const { start } = recordStarts()
  assert.equal(coordinator.startManual(config, {}, start), true)
  assert.equal(existsSync(SCHEDULE_FILE), false)
})

test('a restart skips a missed scheduled scan when the schedule says so', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30, missed_run: 'skip' })
  coordinator.scheduleChanged(config, 1_000)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 5_000)
  assert.equal(restarted.statusFields().next_check, 5_000 + 30 * 60)
  await restarted.runDue(() => config, neverScan, 5_000)
})

test('schedule changes persist across restarts while an idle disabled schedule stays off the disk', async () => {
  const disabled = withSchedule({ enabled: false })
  const enabled = withSchedule({ enabled: true, mode: 'interval', interval_minutes: 30 })
  const edited = withSchedule({ enabled: true, mode: 'interval', interval_minutes: 90 })
  const now = 1_000
  let coordinator = freshCoordinator()
  const restart = (config: Config) => {
    coordinator = createScanCoordinator()
    coordinator.restoreSchedule(config, now)
  }

  await coordinator.runDue(() => disabled, neverScan, now)
  assert.deepEqual(savedSchedule(), { signature: JSON.stringify(disabled.scan_schedule), next: null, pending: false })
  await coordinator.runDue(() => enabled, neverScan, now)
  assert.deepEqual(savedSchedule(), {
    signature: JSON.stringify(enabled.scan_schedule),
    next: now + 30 * 60,
    pending: false,
  })
  await coordinator.runDue(() => edited, neverScan, now)
  assert.deepEqual(savedSchedule(), {
    signature: JSON.stringify(edited.scan_schedule),
    next: now + 90 * 60,
    pending: false,
  })
  restart(edited)
  assert.equal(coordinator.statusFields().next_check, now + 90 * 60)

  await coordinator.runDue(() => disabled, neverScan, now)
  assert.deepEqual(savedSchedule(), { signature: JSON.stringify(disabled.scan_schedule), next: null, pending: false })
  restart(disabled)
  rmSync(SCHEDULE_FILE)
  for (let tick = 1; tick <= 20; tick += 1) await coordinator.runDue(() => disabled, neverScan, now + tick * 5)
  assert.equal(existsSync(SCHEDULE_FILE), false)
})

test('a schedule that has no next time is saved once, and idle ticks then stay off the disk', async () => {
  const coordinator = freshCoordinator()
  const noDays = withSchedule({ mode: 'weekly', times: ['02:30'], weekdays: [], timezone: 'UTC' })
  coordinator.scheduleChanged(noDays, 1_000)
  assert.deepEqual(savedSchedule(), { signature: JSON.stringify(noDays.scan_schedule), next: null, pending: false })
  rmSync(SCHEDULE_FILE)
  for (let tick = 1; tick <= 20; tick += 1) await coordinator.runDue(() => noDays, neverScan, 1_000 + tick * 5)
  assert.equal(existsSync(SCHEDULE_FILE), false)

  const thursdays = withSchedule({ mode: 'weekly', times: ['02:30'], weekdays: [4], timezone: 'UTC' })
  const saved = { signature: JSON.stringify(thursdays.scan_schedule), next: 9_000, pending: false }
  coordinator.scheduleChanged(thursdays, 1_200)
  assert.deepEqual(savedSchedule(), saved, 'An edited schedule saves its next check at once')
  coordinator.scheduleChanged(withSchedule({ ...noDays.scan_schedule, enabled: false }), 1_300)
  assert.equal(coordinator.statusFields().next_check, null)
  coordinator.scheduleChanged(thursdays, 1_400)
  assert.deepEqual(savedSchedule(), saved, 'So does one switched on')
})

test('a weekly schedule keeps its next check through the week before the clocks go forward', async () => {
  const at = (time: string) => Date.parse(time) / 1000
  const changes = [
    { timezone: 'Europe/Berlin', last: '2027-03-21T01:30Z', next: '2027-04-04T00:30Z', later: '2027-04-11T00:30Z' },
    { timezone: 'America/New_York', last: '2027-03-07T07:30Z', next: '2027-03-21T06:30Z', later: '2027-03-28T06:30Z' },
  ]
  for (const { timezone, last, next, later } of changes) {
    const coordinator = freshCoordinator()
    const config = withSchedule({ mode: 'weekly', times: ['02:30'], weekdays: [0], timezone })
    const { calls, start } = recordStarts()
    coordinator.scheduleChanged(config, at(last) - 3_600)
    await coordinator.runDue(() => config, start, at(last))
    assert.equal(calls.length, 1)
    assert.equal(coordinator.statusFields().next_check, at(next))
    assert.equal(savedSchedule().next, at(next))
    rmSync(SCHEDULE_FILE)
    for (let now = at(last) + 5; now < at(next); now += 3_600) await coordinator.runDue(() => config, neverScan, now)
    await coordinator.runDue(() => config, neverScan, at(next) - 5)
    assert.equal(existsSync(SCHEDULE_FILE), false, 'Idle ticks write nothing')
    await coordinator.runDue(() => config, start, at(next))
    assert.equal(calls.length, 2)
    assert.equal(coordinator.statusFields().next_check, at(later))
  }
})

test('a restart works out the next check of a schedule saved without one, and keeps its pending run', async () => {
  const config = withSchedule({ mode: 'weekly', times: ['02:30'], weekdays: [0], timezone: 'Europe/Berlin' })
  const now = Date.parse('2027-03-24T12:00:00Z') / 1000
  const next = Date.parse('2027-04-04T00:30:00Z') / 1000
  const signature = JSON.stringify(config.scan_schedule)
  for (const configAtStart of [config, null]) {
    writeFileSync(SCHEDULE_FILE, JSON.stringify({ signature, next: null, pending: true }))
    const coordinator = createScanCoordinator()
    coordinator.restoreSchedule(configAtStart, now)
    const { calls, start } = recordStarts()
    await coordinator.runDue(() => config, start, now)
    assert.equal(coordinator.statusFields().next_check, next)
    assert.deepEqual(savedSchedule(), { signature, next, pending: false })
    assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
  }
})

const ADDITIONAL_SONARR: Partial<Config> = {
  arr_instances: [
    {
      id: 'uhd4k',
      kind: 'sonarr',
      name: 'Sonarr 4K',
      url: 'http://sonarr4k',
      key: 'second-key',
      category: '',
      sabnzbd_category: '',
      scope: { anime_only: false, include_tags: [], exclude_tags: [], root_folders: [] },
    },
  ],
}

test('without a connected library no automatic scan is scheduled and the disk is left alone', async () => {
  for (const library of [{}, { sonarr_url: 'http://sonarr' }, { radarr_key: 'radarr-key' }])
    for (const enabled of [true, false]) {
      const coordinator = freshCoordinator()
      const config = withSchedule({ enabled, interval_minutes: 30 }, library)
      coordinator.restoreSchedule(config, 1_000)
      for (let now = 1_000; now <= 10_000; now += 500) await coordinator.runDue(() => config, neverScan, now)
      assert.equal(coordinator.statusFields().next_check, null)
      assert.equal(existsSync(SCHEDULE_FILE), false)
    }
})

test('connecting any library instance starts the saved schedule', async () => {
  for (const library of [SONARR, RADARR, ADDITIONAL_SONARR]) {
    const coordinator = freshCoordinator()
    const schedule = { interval_minutes: 30 }
    coordinator.restoreSchedule(withSchedule(schedule, {}), 1_000)
    const config = withSchedule(schedule, library)
    coordinator.scheduleChanged(config, 5_000)
    assert.equal(coordinator.statusFields().next_check, 6_800)
    assert.equal(savedSchedule().next, 6_800)
    const { calls, start } = recordStarts()
    await coordinator.runDue(() => config, start, 6_795)
    assert.deepEqual(calls, [])
    await coordinator.runDue(() => config, start, 6_800)
    assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
  }
})

test('disconnecting the last library drops the next and the pending scan, and reconnecting starts the schedule again', async () => {
  const coordinator = freshCoordinator()
  const connected = withSchedule({ interval_minutes: 30 })
  const disconnected = withSchedule({ interval_minutes: 30 }, {})
  coordinator.scheduleChanged(connected, 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => connected, neverScan, 2_800)
  assert.equal(savedSchedule().pending, true)

  coordinator.scheduleChanged(disconnected, 2_900)
  await scan.finish()
  assert.equal(coordinator.statusFields().next_check, null)
  assert.partialDeepStrictEqual(savedSchedule(), { next: null, pending: false })
  rmSync(SCHEDULE_FILE)
  for (let now = 2_900; now <= 9_000; now += 500) await coordinator.runDue(() => disconnected, neverScan, now)
  assert.equal(existsSync(SCHEDULE_FILE), false, 'Idle ticks write nothing')

  coordinator.scheduleChanged(connected, 9_000)
  assert.equal(coordinator.statusFields().next_check, 10_800)
  await coordinator.runDue(() => connected, neverScan, 9_005)
  assert.equal(savedSchedule().next, 10_800)
})

test('editing or removing an instance while a library stays connected keeps the next and the pending scan', async () => {
  const coordinator = freshCoordinator()
  const schedule = { interval_minutes: 30 }
  coordinator.scheduleChanged(withSchedule(schedule, { ...SONARR, ...RADARR }), 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => withSchedule(schedule, { ...SONARR, ...RADARR }), neverScan, 2_800)
  const saved = savedSchedule()
  assert.partialDeepStrictEqual(saved, { next: 4_600, pending: true })
  for (const library of [SONARR, { ...SONARR, sonarr_url: 'http://moved' }, RADARR]) {
    coordinator.scheduleChanged(withSchedule(schedule, library), 2_900)
    assert.equal(coordinator.statusFields().next_check, 4_600)
    assert.deepEqual(savedSchedule(), saved)
  }
  await scan.finish()
})

test('a restart without a connected library drops the saved next, pending and interrupted scan', async () => {
  const connected = withSchedule({ interval_minutes: 30 })
  const disconnected = withSchedule({ interval_minutes: 30 }, {})
  const signature = JSON.stringify(connected.scan_schedule)
  for (const held of [
    { next: 2_800, pending: false },
    { next: 2_800, pending: true },
    { next: null, pending: false, running: true },
  ]) {
    writeFileSync(SCHEDULE_FILE, JSON.stringify({ signature, ...held }))
    const coordinator = createScanCoordinator()
    coordinator.restoreSchedule(disconnected, 5_000)
    await coordinator.runDue(() => disconnected, neverScan, 5_005)
    assert.equal(coordinator.statusFields().next_check, null)
    assert.deepEqual(savedSchedule(), { signature, next: null, pending: false })
    await coordinator.runDue(() => connected, neverScan, 6_000)
    assert.equal(coordinator.statusFields().next_check, 7_800, 'Connecting later starts the schedule from then')
  }
})
