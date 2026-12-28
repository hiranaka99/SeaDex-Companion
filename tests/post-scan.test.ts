import assert from 'node:assert/strict'
import { describe, test, type TestContext } from 'node:test'
import { DEFAULT_CONFIG } from '../server/config.js'
import { configRoutes } from '../server/config-routes.js'
import { HttpError } from '../server/http-error.js'
import { scanRequests } from '../server/http.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { arrWebhookEvent } from '../server/arr-webhook-events.js'
import { createScanService, type ScanDependencies } from '../server/scan.js'
import { recentLog } from '../server/logging.js'
import { settleJsonWrites } from '../server/persistence.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import type { LocalItem } from '../server/types.js'
import { sendToDiscord } from '../server/notifications.js'
import { stubAniList } from './support/anilist.js'
import { resultItem, seedResults } from './support/results.js'
import { callRoute } from './support/routes.js'

const items: LocalItem[] = [{ arr: 'Sonarr', id: 1, title: 'Anime 1', seasons: { 1: { groups: [], size: 0 } } }]

function scanFixture(overrides: ScanDependencies) {
  return createScanService({
    seadexBest: async () => new Map(),
    localItems: async () => items,
    anilist: stubAniList({ chain: () => [] }),
    loadUserRules: () => ({ mappings: {}, exclusions: [] }),
    recordReleaseChanges: async () => {},
    onScanFinished: () => {},
    settleImports: () => 0,
    syncArrTags: async () => {},
    unmonitorBestOwned: async () => {},
    autoNotifyNew: async () => 0,
    recordScanHistory: async (comparison, at, _file, trigger, metadata) =>
      buildScanHistoryEntry(comparison, at, trigger, metadata),
    ...overrides,
  })
}

async function idle(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve))
    await settleJsonWrites()
  }
}

async function withScanState(run: () => Promise<void>): Promise<void> {
  createScanCoordinator()
  await seedResults([])
  await run()
}

test('a scan unlocks once its results are saved, and the next one waits for its status tags and notifications', () =>
  withScanState(async () => {
    const firstTags = Promise.withResolvers<void>()
    const firstNotifications = Promise.withResolvers<number>()
    const events: string[] = []
    let tagSyncs = 0
    let notificationRuns = 0
    const service = scanFixture({
      syncArrTags: async () => {
        const scan = ++tagSyncs
        events.push(`tags ${scan}`)
        if (scan === 1) await firstTags.promise
        events.push(`tags ${scan} done`)
      },
      autoNotifyNew: async () => {
        const scan = ++notificationRuns
        events.push(`notifications ${scan}`)
        if (scan === 1) await firstNotifications.promise
        events.push(`notifications ${scan} done`)
        return 0
      },
    })
    let firstFinished = false
    void service.run(DEFAULT_CONFIG).then(() => {
      firstFinished = true
    })
    await idle()
    assert.ok(firstFinished, 'The first scan finished while its tags and notifications are running')
    assert.equal(scanCoordinator().statusFields().running, false, 'The first scan unlocked')
    const second = service.run(DEFAULT_CONFIG)
    await idle()
    assert.deepEqual(events, ['tags 1', 'notifications 1'], 'The second scan writes nothing yet')
    firstTags.resolve()
    await idle()
    assert.ok(!events.includes('notifications 2'), 'The second scan sends nothing before the first is done')
    firstNotifications.resolve(0)
    await second
    await idle()
    assert.ok(events.includes('tags 2 done') && events.includes('notifications 2 done'))
    assert.ok(events.indexOf('tags 2') > events.indexOf('tags 1 done'))
    assert.ok(events.indexOf('notifications 2') > events.indexOf('notifications 1 done'))
  }))

test('a failed tag sync or notification run leaves the other done and logs a warning', () =>
  withScanState(async () => {
    for (const failing of ['tags', 'notifications'] as const) {
      const done: string[] = []
      const service = scanFixture({
        syncArrTags: async () => {
          await idle()
          if (failing === 'tags') throw new Error('tags rejected')
          done.push('tags')
        },
        autoNotifyNew: async () => {
          await idle()
          if (failing === 'notifications') throw new Error('webhook rejected')
          done.push('notifications')
          return 0
        },
      })
      await service.run(DEFAULT_CONFIG)
      await scanCoordinator().postScanSettled()
      assert.deepEqual(done, [failing === 'tags' ? 'notifications' : 'tags'])
      assert.ok(
        recentLog().lines.some(line =>
          line.includes(
            failing === 'tags'
              ? 'Status tags could not be written: tags rejected'
              : 'Scan results were saved, but notifications failed: webhook rejected',
          ),
        ),
      )
    }
  }))

test('a partial scan writes status tags but sends no notifications, and the earlier ones still hold the next scan', t =>
  withScanState(async () => {
    const earlierNotifications = Promise.withResolvers<number>()
    await scanFixture({ autoNotifyNew: () => earlierNotifications.promise }).run(DEFAULT_CONFIG)
    const sonarr: Record<string, unknown> = { '/api': { current: 'v3' }, '/api/v3/series': [], '/api/v3/tag': [] }
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.host !== 'sonarr') throw new Error('Radarr is down')
      return url.pathname in sonarr ? Response.json(sonarr[url.pathname]) : new Response('', { status: 404 })
    })
    const ran: string[] = []
    await scanFixture({
      localItems: undefined,
      syncArrTags: async () => {
        ran.push('tags')
      },
      autoNotifyNew: async () => {
        ran.push('notifications')
        return 0
      },
    }).run({
      ...DEFAULT_CONFIG,
      sonarr_url: 'http://sonarr',
      sonarr_key: 'key',
      radarr_url: 'http://radarr',
      radarr_key: 'key',
    })
    let settled = false
    const postScan = scanCoordinator()
      .postScanSettled()
      .then(() => {
        settled = true
      })
    await idle()
    assert.equal(settled, false, "The earlier scan's notifications are still running")
    earlierNotifications.resolve(0)
    await postScan
    assert.ok(Object.keys(scanCoordinator().statusFields().source_errors).length > 0, 'The scan is partial')
    assert.deepEqual(ran, ['tags'])
    assert.ok(recentLog().lines.some(line => line.includes('Notifications skipped after partial scan')))
  }))

test('a cancelled notification still updates the notified list, once the earlier notifications are done', () =>
  withScanState(async () => {
    const earlier = Promise.withResolvers<number>()
    const calls: string[] = []
    let scans = 0
    const service = scanFixture({
      updateNotified: () => {
        calls.push(`noted ${++scans}`)
      },
      autoNotifyNew: async () => {
        calls.push(`notifications ${scans}`)
        return earlier.promise
      },
    })
    await service.run(DEFAULT_CONFIG)
    await service.run(DEFAULT_CONFIG)
    assert.equal(scanCoordinator().cancel(), true)
    let settled = false
    const postScan = scanCoordinator()
      .postScanSettled()
      .then(() => {
        settled = true
      })
    await idle()
    assert.deepEqual(calls, ['noted 1', 'notifications 1'], 'The earlier notifications would overwrite the list')
    assert.equal(settled, false, 'The next scan waits for the list')
    earlier.resolve(0)
    await postScan
    assert.deepEqual(calls, ['noted 1', 'notifications 1', 'noted 2'])
  }))

test('the scan history keeps the first failure of a queued scan, not each retry of it', t =>
  withScanState(async () => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 })
    const recorded: string[] = []
    let down = true
    const service = scanFixture({
      seadexBest: async () => {
        if (down) throw new Error('SeaDex unavailable')
        return new Map()
      },
      recordScanHistory: async (comparison, at, _file, trigger, metadata) => {
        const entry = buildScanHistoryEntry(comparison, at, trigger, metadata)
        recorded.push(`${entry.trigger} ${entry.outcome}`)
        return entry
      },
    })
    scanCoordinator().queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 1)
    for (const wait of [10, 300, 300]) {
      t.mock.timers.tick(wait * 1000)
      await scanCoordinator().runDue(() => DEFAULT_CONFIG, service.run)
      assert.equal(scanCoordinator().statusFields().error, 'SeaDex unavailable')
      assert.equal(scanCoordinator().statusFields().webhook_scan.queued, true)
    }
    assert.deepEqual(recorded, ['sonarr failed'])
    down = false
    t.mock.timers.tick(300_000)
    await scanCoordinator().runDue(() => DEFAULT_CONFIG, service.run)
    await scanCoordinator().postScanSettled()
    assert.equal(scanCoordinator().statusFields().webhook_scan.queued, false, 'The titles were read')
    assert.deepEqual(recorded, ['sonarr failed', 'sonarr success'])
  }))

test('a scan cancelled while the last one writes its status tags writes and sends nothing', () =>
  withScanState(async () => {
    const firstTags = Promise.withResolvers<void>()
    const calls: string[] = []
    let tagSyncs = 0
    const service = scanFixture({
      syncArrTags: async () => {
        calls.push('tags')
        if (++tagSyncs === 1) await firstTags.promise
      },
      autoNotifyNew: async () => {
        calls.push('notifications')
        return 0
      },
    })
    await service.run(DEFAULT_CONFIG)
    const second = service.run(DEFAULT_CONFIG)
    await idle()
    assert.equal(scanCoordinator().cancel(), true)
    await second
    assert.equal(scanCoordinator().statusFields().cancelled, true)
    firstTags.resolve()
    await scanCoordinator().postScanSettled()
    assert.deepEqual(calls, ['tags', 'notifications'], 'Only the first scan wrote tags and sent notifications')
  }))

test('monitoring changes are written after the status tags, and the next scan waits for them', () =>
  withScanState(async () => {
    const tags = Promise.withResolvers<void>()
    const firstMonitoring = Promise.withResolvers<void>()
    const events: string[] = []
    let scans = 0
    const service = scanFixture({
      syncArrTags: async (_config, input) => {
        const scan = ++scans
        events.push(`tags ${scan}`)
        if (scan === 1) await tags.promise
        events.push(`tags ${scan} done`)
        assert.deepEqual(input.items, items)
      },
      unmonitorBestOwned: async (_config, input) => {
        events.push(`monitoring ${scans}`)
        assert.deepEqual(input.items, items, 'The writer is handed what the scan loaded')
        assert.equal(input.results.length, 1, 'and its committed results')
        if (scans === 1) await firstMonitoring.promise
        events.push(`monitoring ${scans} done`)
      },
    })
    await service.run(DEFAULT_CONFIG)
    await idle()
    assert.deepEqual(events, ['tags 1'], 'Nothing is unmonitored while the status tags are written')
    tags.resolve()
    await idle()
    assert.deepEqual(events, ['tags 1', 'tags 1 done', 'monitoring 1'])
    const second = service.run(DEFAULT_CONFIG)
    await idle()
    assert.deepEqual(events.slice(3), [], 'The next scan writes nothing before the last one is done unmonitoring')
    firstMonitoring.resolve()
    await second
    await scanCoordinator().postScanSettled()
    assert.deepEqual(events.slice(3), [
      'monitoring 1 done',
      'tags 2',
      'tags 2 done',
      'monitoring 2',
      'monitoring 2 done',
    ])
  }))

test('a failed monitoring change leaves the status tags and notifications done, and a cancelled scan writes none', () =>
  withScanState(async () => {
    const done: string[] = []
    await scanFixture({
      syncArrTags: async () => {
        done.push('tags')
      },
      unmonitorBestOwned: async () => {
        throw new Error('Sonarr rejected it')
      },
      autoNotifyNew: async () => {
        done.push('notifications')
        return 0
      },
    }).run(DEFAULT_CONFIG)
    await scanCoordinator().postScanSettled()
    assert.deepEqual(done.sort(), ['notifications', 'tags'])
    assert.ok(
      recentLog().lines.some(line => line.includes('Monitoring changes could not be written: Sonarr rejected it')),
    )

    const tags = Promise.withResolvers<void>()
    const unmonitored: number[] = []
    let scans = 0
    const service = scanFixture({
      syncArrTags: async () => {
        if (++scans === 1) await tags.promise
      },
      unmonitorBestOwned: async () => {
        unmonitored.push(scans)
      },
    })
    await service.run(DEFAULT_CONFIG)
    const second = service.run(DEFAULT_CONFIG)
    await idle()
    assert.equal(scanCoordinator().cancel(), true)
    await second
    tags.resolve()
    await scanCoordinator().postScanSettled()
    assert.deepEqual(unmonitored, [1], 'Only the scan that was not cancelled unmonitored anything')
  }))

test('Discord messages are spaced out, with no pause after the last one', async t => {
  const events: string[] = []
  t.mock.method(globalThis, 'fetch', async () => {
    events.push('message')
    return new Response(null, { status: 204 })
  })
  const results = ['One', 'Two', 'Three'].map(title => resultItem({ title }))
  const sent = await sendToDiscord('https://discord.example/webhook', results, undefined, async milliseconds => {
    events.push(`pause ${milliseconds}`)
  })
  assert.equal(sent, 3)
  assert.deepEqual(events, ['message', 'pause 500', 'message', 'pause 500', 'message'])
})

describe('when Discord accepts no more messages for now', () => {
  const limited = (retryAfter: number) => Response.json({ retry_after: retryAfter }, { status: 429 })
  const accepted = () => new Response(null, { status: 204 })

  async function send(t: TestContext, answer: (request: number) => Response) {
    let requests = 0
    const discord = t.mock.method(globalThis, 'fetch', async () => answer(++requests))
    const pauses: number[] = []
    const results = ['One', 'Two', 'Three'].map(title => resultItem({ title }))
    const sent = await sendToDiscord('https://discord.example/webhook', results, undefined, async milliseconds => {
      pauses.push(milliseconds)
    })
    // A second mock over this one would outlive the test.
    discord.mock.restore()
    return { sent, requests, pauses }
  }

  test('a message waits as long as Discord asks and is sent again', async t => {
    const answers = [accepted, () => limited(12.5), accepted, accepted]
    assert.deepEqual(await send(t, request => answers[request - 1]()), {
      sent: 3,
      requests: 4,
      pauses: [500, 12_500, 500],
    })
  })

  test('the wait is read from the header when the answer is no JSON', async t => {
    const page = () => new Response('<html>', { status: 429, headers: { 'Retry-After': '7' } })
    const { sent, pauses } = await send(t, request => (request === 1 ? page() : accepted()))
    assert.deepEqual([sent, pauses[0]], [3, 7_000])
  })

  test('the batch stops when the wait is too long or never ends', async t => {
    assert.deepEqual(await send(t, () => limited(3_600)), { sent: 0, requests: 1, pauses: [] })
    assert.deepEqual(await send(t, () => limited(1)), { sent: 0, requests: 5, pauses: [1_000, 1_000, 1_000, 1_000] })
  })
})

test('no text in a Discord message can mention anyone', async t => {
  const bodies: { allowed_mentions?: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return new Response(null, { status: 204 })
  })
  await sendToDiscord('https://discord.example/webhook', [resultItem({ title: '@everyone' })])
  assert.deepEqual(
    bodies.map(body => body.allowed_mentions),
    [{ parse: [] }],
  )
})

test('cancelling after a scan unlocks stops its status tags and notifications', () =>
  withScanState(async () => {
    const untilCancelled = () =>
      new Promise<never>((_resolve, reject) => {
        const signal = scanRequests.getStore()
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    const service = scanFixture({ syncArrTags: untilCancelled, autoNotifyNew: untilCancelled })
    await service.run(DEFAULT_CONFIG)
    assert.equal(scanCoordinator().statusFields().running, false, 'The scan unlocked')
    assert.equal(scanCoordinator().cancel(), true, 'The status tags and notifications can still be cancelled')
    await scanCoordinator().postScanSettled()
    const log = recentLog().lines
    assert.ok(log.some(line => line.includes('Status tags were cancelled')))
    assert.ok(log.some(line => line.includes('Scan results were saved, but notifications were cancelled')))
    assert.equal(scanCoordinator().cancel(), false, 'Nothing is left to cancel')
  }))

test('removing status tags waits for the last scan, and refuses when a scan starts meanwhile', () =>
  withScanState(async () => {
    const tags = Promise.withResolvers<void>()
    await scanFixture({ syncArrTags: () => tags.promise }).run(DEFAULT_CONFIG)
    const refused = assert.rejects(callRoute(configRoutes, 'POST', '/api/arr-tags/remove'), (error: unknown) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 409)
      return true
    })
    await idle()
    const next = Promise.withResolvers<void>()
    const running = scanCoordinator().admit(() => next.promise)
    tags.resolve()
    await refused
    next.resolve()
    await running
  }))
