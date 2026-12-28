import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { arrWebhookEvent } from '../server/arr-webhook-events.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { onLiveChange } from '../server/live-changes.js'
import { endInstallHold, holdForInstall } from '../server/lifecycle.js'
import { onLogLine } from '../server/logging.js'
import { DATA_DIR } from '../server/paths.js'
import { createScanCoordinator, type ScanCoordinator, type ScanStarter } from '../server/scan-coordinator.js'
import type { Config, ScanScope, ScanTrigger } from '../server/types.js'

const SCHEDULE_FILE = join(DATA_DIR, 'scan_schedule_state.json')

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
  const gate = Promise.withResolvers<void>()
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
  const gate = Promise.withResolvers<void>()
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
  const gate = Promise.withResolvers<void>()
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
  const tags = Promise.withResolvers<void>()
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
      source_errors: { Sonarr: 'HTTP 400' },
    }),
  )
  coordinator.clearProgress()
  assert.deepEqual(coordinator.statusFields(), { ...before, scan_revision: coordinator.statusFields().scan_revision })
})

test("the next scan is handed the last scan's post-scan work to wait for", async () => {
  const coordinator = createScanCoordinator()
  const work = {
    arrWrites: Promise.withResolvers<void>().promise,
    notifications: Promise.withResolvers<void>().promise,
  }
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

  const notifications = Promise.withResolvers<void>()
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
  const tags = Promise.withResolvers<void>()
  await coordinator.admit(async scan => scan.afterScan({ arrWrites: tags.promise, notifications: Promise.resolve() }))
  const answer = coordinator.idle()
  const next = holdScan(coordinator)
  tags.resolve()
  assert.equal(await answer, false)
  await next.finish()
})

test('a whole scan run during the wait is waited for in turn', async () => {
  const coordinator = createScanCoordinator()
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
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

const signatureOf = ({ scan_schedule }: Config): string => JSON.stringify({ ...scan_schedule, missed_run: 'run_once' })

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
    sources: ['sonarr', 'radarr'],
  })
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_012)
  assert.deepEqual(calls, [], 'each webhook restarts the debounce')
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_013)
  assert.deepEqual(calls, [{ trigger: 'sonarr+radarr', scope: { sonarr: [10], radarr: [20] } }])
  assert.deepEqual(coordinator.statusFields().webhook_scan, { queued: false, sources: [] })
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
  assert.deepEqual(calls, [{ trigger: 'sonarr+radarr', scope: { sonarr: [10], uhd4k: [11], films2: [20] } }])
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
  assert.deepEqual(calls, [{ trigger: 'import', scope: { uhd4k: [12], sonarr: [13] } }])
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
  assert.deepEqual(calls, [{ trigger: 'sonarr', scope: { sonarr: [10] } }])
})

test('a scheduled scan due while another scan runs waits for it, and runs once', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  assert.equal(coordinator.statusFields().next_check, 2_800)
  const scan = holdScan(coordinator)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => config, start, 2_800)
  await coordinator.runDue(() => config, start, 2_900)
  assert.deepEqual(calls, [])
  assert.equal(coordinator.statusFields().next_check, 2_800, 'the scan stays due')
  await scan.finish()
  await coordinator.runDue(() => config, start, 3_000)
  await coordinator.runDue(() => config, start, 3_005)
  assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
  assert.equal(savedSchedule().next, 3_000 + 30 * 60)
})

test('a webhook that comes due during a scheduled scan starts on the same tick, and reads the configuration again', async t => {
  const coordinator = freshCoordinator()
  const saved = withSchedule({ interval_minutes: 30 })
  const edited: Config = { ...saved, sonarr_url: 'http://sonarr-moved' }
  let config = saved
  coordinator.scheduleChanged(saved, 1_000)
  t.mock.timers.enable({ apis: ['Date'], now: 2_800_000 })
  const started: { given: Config; trigger: ScanTrigger; scope: ScanScope }[] = []
  const start = async (given: Config, trigger: ScanTrigger, scope: ScanScope) => {
    started.push({ given, trigger, scope })
    if (trigger !== 'scheduled') return
    coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_860)
    t.mock.timers.setTime(3_400_000)
    config = edited
  }
  await coordinator.runDue(() => config, start)
  assert.deepEqual(
    started.map(({ trigger, scope }) => ({ trigger, scope })),
    [
      { trigger: 'scheduled', scope: {} },
      { trigger: 'sonarr', scope: { sonarr: [10] } },
    ],
  )
  assert.equal(started[0].given, saved)
  assert.equal(started[1].given, edited, 'The queued scan runs with the settings saved during the scheduled scan')
})

test('a scheduled scan due while webhooks are queued takes their place as one full scheduled scan', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_795)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => config, start, 2_800)
  assert.deepEqual(calls, [], 'the scheduled run waits behind the queued webhook')
  assert.equal(savedSchedule().next, 2_800)
  await coordinator.runDue(() => config, start, 2_805)
  assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
  assert.equal(savedSchedule().next, 2_805 + 30 * 60)
  assert.equal(coordinator.statusFields().webhook_scan.queued, false)
  await coordinator.runDue(() => config, start, 2_900)
  assert.equal(calls.length, 1, 'the webhook was absorbed by the scheduled scan')
})

test('a full manual scan empties the queue and takes the place of a due scheduled scan, also after a restart', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 2_795)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => config, neverScan, 2_800)
  assert.equal(coordinator.startManual(config, {}, start, 2_800), true)
  assert.deepEqual(calls, [{ trigger: 'manual', scope: {} }])
  assert.equal(coordinator.statusFields().webhook_scan.queued, false)
  await coordinator.runDue(() => config, neverScan, 2_900)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_910)
  await restarted.runDue(() => config, neverScan, 2_910)
})

test('a manual scan of one title leaves the queue waiting', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 1_000)
  const { calls, start } = recordStarts()
  assert.equal(coordinator.startManual(DEFAULT_CONFIG, { sonarr: [3] }, start), true)
  assert.equal(coordinator.statusFields().webhook_scan.queued, true)
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 1_010)
  assert.deepEqual(calls, [
    { trigger: 'manual', scope: { sonarr: [3] } },
    { trigger: 'sonarr', scope: { sonarr: [10] } },
  ])
})

test('a manual scan of one title leaves a due scheduled scan waiting, also across a restart', async () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => config, neverScan, 2_800)
  await scan.finish()
  const { calls, start } = recordStarts()
  assert.equal(coordinator.startManual(config, { radarr: [4] }, start, 2_805), true)
  assert.equal(savedSchedule().next, 2_800)
  const restarted = createScanCoordinator()
  restarted.restoreSchedule(config, 2_810)
  await restarted.runDue(() => config, start, 2_810)
  assert.deepEqual(calls, [
    { trigger: 'manual', scope: { radarr: [4] } },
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
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /\[WARNING\]/)
  } finally {
    allowWrites()
    stopListening()
  }
})

test('settings whose schedule cannot be saved are still taken', () => {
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
})

test('a manual scan with no scheduled scan due leaves the schedule file alone', () => {
  const coordinator = freshCoordinator()
  const config = withSchedule({ interval_minutes: 30 })
  coordinator.scheduleChanged(config, 1_000)
  rmSync(SCHEDULE_FILE)
  const { start } = recordStarts()
  assert.equal(coordinator.startManual(config, {}, start, 1_100), true)
  assert.equal(existsSync(SCHEDULE_FILE), false)
})

test('a schedule saved by 3.7.0 keeps its next check, and a scan missed while offline runs once, also where it was set to be skipped', async () => {
  const config = withSchedule({ interval_minutes: 30 })
  for (const missed_run of ['run_once', 'skip']) {
    const signature = JSON.stringify({ ...config.scan_schedule, missed_run })
    writeFileSync(SCHEDULE_FILE, JSON.stringify({ signature, next: 6_000, pending: false }))
    const coordinator = createScanCoordinator()
    coordinator.restoreSchedule(config, 5_000)
    assert.equal(coordinator.statusFields().next_check, 6_000)
    await coordinator.runDue(() => config, neverScan, 5_005)
    const restarted = createScanCoordinator()
    restarted.restoreSchedule(config, 7_000)
    const { calls, start } = recordStarts()
    await restarted.runDue(() => config, start, 7_000)
    await restarted.runDue(() => config, start, 7_005)
    assert.deepEqual(calls, [{ trigger: 'scheduled', scope: {} }])
    assert.deepEqual(savedSchedule(), { signature: signatureOf(config), next: 7_000 + 30 * 60 })
  }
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
  assert.deepEqual(savedSchedule(), { signature: signatureOf(disabled), next: null })
  await coordinator.runDue(() => enabled, neverScan, now)
  assert.deepEqual(savedSchedule(), { signature: signatureOf(enabled), next: now + 30 * 60 })
  await coordinator.runDue(() => edited, neverScan, now)
  assert.deepEqual(savedSchedule(), { signature: signatureOf(edited), next: now + 90 * 60 })
  restart(edited)
  assert.equal(coordinator.statusFields().next_check, now + 90 * 60)

  await coordinator.runDue(() => disabled, neverScan, now)
  assert.deepEqual(savedSchedule(), { signature: signatureOf(disabled), next: null })
  restart(disabled)
  rmSync(SCHEDULE_FILE)
  for (let tick = 1; tick <= 20; tick += 1) await coordinator.runDue(() => disabled, neverScan, now + tick * 5)
  assert.equal(existsSync(SCHEDULE_FILE), false)
})

test('an edited schedule and one switched on save their next check at once', () => {
  const coordinator = freshCoordinator()
  const thursdays = withSchedule({ mode: 'weekly', times: ['02:30'], weekdays: [4], timezone: 'UTC' })
  const saved = { signature: signatureOf(thursdays), next: 9_000 }
  coordinator.scheduleChanged(thursdays, 1_200)
  assert.deepEqual(savedSchedule(), saved, 'An edited schedule saves its next check at once')
  coordinator.scheduleChanged(withSchedule({ ...thursdays.scan_schedule, enabled: false }), 1_300)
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
  const signature = signatureOf(config)
  for (const configAtStart of [config, null]) {
    writeFileSync(SCHEDULE_FILE, JSON.stringify({ signature, next: null, pending: true }))
    const coordinator = createScanCoordinator()
    coordinator.restoreSchedule(configAtStart, now)
    const { calls, start } = recordStarts()
    await coordinator.runDue(() => config, start, now)
    assert.equal(coordinator.statusFields().next_check, next)
    assert.deepEqual(savedSchedule(), { signature, next })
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

test('disconnecting the last library drops the next scan, also one already due, and reconnecting starts the schedule again', async () => {
  const coordinator = freshCoordinator()
  const connected = withSchedule({ interval_minutes: 30 })
  const disconnected = withSchedule({ interval_minutes: 30 }, {})
  coordinator.scheduleChanged(connected, 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => connected, neverScan, 2_800)

  coordinator.scheduleChanged(disconnected, 2_900)
  await scan.finish()
  assert.equal(coordinator.statusFields().next_check, null)
  assert.equal(savedSchedule().next, null)
  rmSync(SCHEDULE_FILE)
  for (let now = 2_900; now <= 9_000; now += 500) await coordinator.runDue(() => disconnected, neverScan, now)
  assert.equal(existsSync(SCHEDULE_FILE), false, 'Idle ticks write nothing')

  coordinator.scheduleChanged(connected, 9_000)
  assert.equal(coordinator.statusFields().next_check, 10_800)
  await coordinator.runDue(() => connected, neverScan, 9_005)
  assert.equal(savedSchedule().next, 10_800)
})

test('editing or removing an instance while a library stays connected keeps a scan already due', async () => {
  const coordinator = freshCoordinator()
  const schedule = { interval_minutes: 30 }
  coordinator.scheduleChanged(withSchedule(schedule, { ...SONARR, ...RADARR }), 1_000)
  const scan = holdScan(coordinator)
  await coordinator.runDue(() => withSchedule(schedule, { ...SONARR, ...RADARR }), neverScan, 2_800)
  const saved = savedSchedule()
  assert.equal(saved.next, 2_800)
  for (const library of [SONARR, { ...SONARR, sonarr_url: 'http://moved' }, RADARR]) {
    coordinator.scheduleChanged(withSchedule(schedule, library), 2_900)
    assert.equal(coordinator.statusFields().next_check, 2_800)
    assert.deepEqual(savedSchedule(), saved)
  }
  await scan.finish()
})

test('a restart without a connected library drops the saved next scan', async () => {
  const connected = withSchedule({ interval_minutes: 30 })
  const disconnected = withSchedule({ interval_minutes: 30 }, {})
  const signature = signatureOf(connected)
  for (const held of [
    { next: 2_800, pending: false },
    { next: 2_800, pending: true },
  ]) {
    writeFileSync(SCHEDULE_FILE, JSON.stringify({ signature, ...held }))
    const coordinator = createScanCoordinator()
    coordinator.restoreSchedule(disconnected, 5_000)
    await coordinator.runDue(() => disconnected, neverScan, 5_005)
    assert.equal(coordinator.statusFields().next_check, null)
    assert.deepEqual(savedSchedule(), { signature, next: null })
    await coordinator.runDue(() => connected, neverScan, 6_000)
    assert.equal(coordinator.statusFields().next_check, 7_800, 'Connecting later starts the schedule from then')
  }
})

describe('titles taken from the queue by a scan that does not read them', () => {
  const START = 1_000_000
  const RETRY = 5 * 60

  /** Scans that end as told: `read` names the instances that could not be read, and without it the scan fails. */
  function scans(coordinator: ScanCoordinator) {
    const calls: Array<{ trigger: ScanTrigger; scope: ScanScope; retry: boolean }> = []
    const outcome: { read?: string[]; cancelled?: boolean; during?: () => void } = {}
    const start: ScanStarter = (_config, trigger, scope) => {
      const admitted = coordinator.admit(async scan => {
        calls.push({ trigger, scope, retry: scan.retry })
        outcome.during?.()
        if (outcome.cancelled) coordinator.cancel()
        else if (outcome.read) scan.titlesRead(outcome.read)
      }, scope)
      assert.ok(admitted)
      return admitted
    }
    return { calls, outcome, start }
  }

  function queued(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date'], now: START * 1000 })
    const coordinator = freshCoordinator()
    coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10)
    coordinator.queueWebhook(arrWebhookEvent('radarr', 'MovieAdded'), 20)
    const { calls, outcome, start } = scans(coordinator)
    const tick = async (at: number, config: Config = DEFAULT_CONFIG) => {
      t.mock.timers.setTime((START + at) * 1000)
      await coordinator.runDue(() => config, start)
    }
    return { coordinator, calls, outcome, start, tick }
  }
  const both = { sonarr: [10], radarr: [20] }

  test('are tried again after five minutes, as often as it takes', async t => {
    const { coordinator, calls, outcome, tick } = queued(t)
    await tick(10)
    assert.deepEqual(coordinator.statusFields().webhook_scan, { queued: true, sources: ['sonarr', 'radarr'] })
    await tick(9 + RETRY)
    assert.equal(calls.length, 1)
    await tick(10 + RETRY)
    outcome.read = []
    await tick(10 + 2 * RETRY)
    assert.deepEqual(calls, [
      { trigger: 'sonarr+radarr', scope: both, retry: false },
      { trigger: 'sonarr+radarr', scope: both, retry: true },
      { trigger: 'sonarr+radarr', scope: both, retry: true },
    ])
    assert.equal(coordinator.statusFields().webhook_scan.queued, false)
  })

  test('are kept for the instances that were down only', async t => {
    const { coordinator, calls, outcome, tick } = queued(t)
    outcome.read = ['radarr']
    await tick(10)
    assert.deepEqual(coordinator.statusFields().webhook_scan, { queued: true, sources: ['radarr'] })
    await tick(10 + RETRY)
    assert.deepEqual(calls[1], { trigger: 'radarr', scope: { radarr: [20] }, retry: true })
  })

  test('are dropped when the person cancels their scan, and kept when a full scan is cancelled', async t => {
    const { coordinator, calls, outcome, start, tick } = queued(t)
    outcome.cancelled = true
    assert.equal(coordinator.startManual(DEFAULT_CONFIG, {}, start), true)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(coordinator.statusFields().webhook_scan.queued, true)
    await tick(RETRY)
    assert.deepEqual(calls[1].scope, both)
    assert.equal(coordinator.statusFields().webhook_scan.queued, false)
  })

  test('are read by a scheduled scan that comes due during their wait, and kept when that fails too', async t => {
    const { coordinator, calls, tick } = queued(t)
    const config = withSchedule({ interval_minutes: 5 })
    coordinator.scheduleChanged(config, START - 285)
    await tick(10, config)
    await tick(15, config)
    assert.deepEqual(
      calls.map(({ trigger }) => trigger),
      ['sonarr+radarr', 'scheduled'],
    )
    assert.equal(coordinator.statusFields().webhook_scan.queued, true)
  })

  test('go with a title queued meanwhile, after its shorter wait', async t => {
    const { coordinator, calls, outcome, tick } = queued(t)
    outcome.during = () => coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 11)
    await tick(10)
    outcome.during = undefined
    await tick(20)
    assert.deepEqual(calls[1], { trigger: 'sonarr+radarr', scope: { sonarr: [11, 10], radarr: [20] }, retry: false })
  })
})

test('an import is queued while a scan that reads its title runs, before the results know it', async () => {
  const coordinator = freshCoordinator()
  const accepts = (id: number, instanceId?: string) =>
    coordinator.queueWebhook(arrWebhookEvent('sonarr', 'Download'), id, 1_000, { instanceId }).accepted
  for (const [scope, expected] of [
    [{}, [true, true, true]],
    [{ sonarr: [10] }, [true, false, false]],
  ] as const) {
    const gate = Promise.withResolvers<void>()
    const finished = coordinator.admit(async () => gate.promise, scope as ScanScope)
    assert.deepEqual([accepts(10), accepts(11), accepts(10, 'uhd4k')], expected)
    gate.resolve()
    await finished
    assert.equal(accepts(10), false)
  }
})

test('a clock set back ends the wait of a queued scan', async () => {
  const coordinator = freshCoordinator()
  coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 10, 10_000)
  const { calls, start } = recordStarts()
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 10_005)
  assert.deepEqual(calls, [])
  await coordinator.runDue(() => DEFAULT_CONFIG, start, 6_400)
  assert.equal(calls.length, 1)
})
