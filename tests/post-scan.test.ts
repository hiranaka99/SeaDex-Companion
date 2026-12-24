import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { DEFAULT_CONFIG } from '../server/config.js'
import { configRoutes } from '../server/config-routes.js'
import { HttpError } from '../server/http-error.js'
import { scanRequests } from '../server/http.js'
import { routeTable } from '../server/router.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { createScanService, type ScanDependencies } from '../server/scan.js'
import { recentLog } from '../server/logging.js'
import { settleJsonWrites } from '../server/persistence.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import type { LocalItem } from '../server/types.js'
import { sendToDiscord } from '../server/notifications.js'
import { stubAniList } from './support/anilist.js'
import { resultItem, seedResults } from './support/results.js'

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

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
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

test('status tags and notifications are in flight together after a scan', () =>
  withScanState(async () => {
    const tags = deferred()
    const notifications = deferred<number>()
    const started: string[] = []
    const service = scanFixture({
      syncArrTags: () => {
        started.push('tags')
        return tags.promise
      },
      autoNotifyNew: () => {
        started.push('notifications')
        return notifications.promise
      },
    })
    const scan = service.run(DEFAULT_CONFIG)
    await idle()
    assert.deepEqual(started.sort(), ['notifications', 'tags'])
    tags.resolve()
    notifications.resolve(0)
    await scan
  }))

test('a scan unlocks once its results are saved, and the next one waits for its status tags and notifications', () =>
  withScanState(async () => {
    const firstTags = deferred()
    const firstNotifications = deferred<number>()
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

test('a partial scan writes status tags but sends no notifications, and the earlier ones still hold the next scan', () =>
  withScanState(async () => {
    const earlierNotifications = deferred<number>()
    await scanFixture({ autoNotifyNew: () => earlierNotifications.promise }).run(DEFAULT_CONFIG)
    const original = globalThis.fetch
    const sonarr: Record<string, unknown> = { '/api': { current: 'v3' }, '/api/v3/series': [], '/api/v3/tag': [] }
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.host !== 'sonarr') throw new Error('Radarr is down')
      return url.pathname in sonarr ? Response.json(sonarr[url.pathname]) : new Response('', { status: 404 })
    }
    const ran: string[] = []
    try {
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
    } finally {
      globalThis.fetch = original
    }
    assert.ok(Object.keys(scanCoordinator().statusFields().source_errors).length > 0, 'The scan is partial')
    assert.deepEqual(ran, ['tags'])
    assert.ok(recentLog().lines.some(line => line.includes('Notifications skipped after partial scan')))
  }))

test('a cancelled notification still forgets the ended ignores, once the earlier notifications are done', () =>
  withScanState(async () => {
    const earlier = deferred<number>()
    const calls: string[] = []
    let scans = 0
    const service = scanFixture({
      forgetEndedIgnores: () => {
        calls.push(`forgotten ${++scans}`)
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
    assert.deepEqual(calls, ['forgotten 1', 'notifications 1'], 'The earlier notifications would overwrite the list')
    assert.equal(settled, false, 'The next scan waits for the list')
    earlier.resolve(0)
    await postScan
    assert.deepEqual(calls, ['forgotten 1', 'notifications 1', 'forgotten 2'])
  }))

test('a scan cancelled while the last one writes its status tags writes and sends nothing', () =>
  withScanState(async () => {
    const firstTags = deferred()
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
    const tags = deferred()
    const firstMonitoring = deferred()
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

    const tags = deferred()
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

test('Discord messages are spaced out, with no pause after the last one', async () => {
  const original = globalThis.fetch
  const events: string[] = []
  globalThis.fetch = async () => {
    events.push('message')
    return new Response(null, { status: 204 })
  }
  try {
    const results = ['One', 'Two', 'Three'].map(title => resultItem({ title }))
    const sent = await sendToDiscord('https://discord.example/webhook', results, undefined, async milliseconds => {
      events.push(`pause ${milliseconds}`)
    })
    assert.equal(sent, 3)
    assert.deepEqual(events, ['message', 'pause 500', 'message', 'pause 500', 'message'])
  } finally {
    globalThis.fetch = original
  }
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
    const tags = deferred()
    await scanFixture({ syncArrTags: () => tags.promise }).run(DEFAULT_CONFIG)
    const response = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse
    const url = new URL('http://companion.test/api/arr-tags/remove')
    const answer = routeTable(configRoutes)
      .match('POST', url.pathname)!
      .route.handle({ request: Readable.from([]) as never, response, url, params: [] })
    const refused = assert.rejects(Promise.resolve(answer), (error: unknown) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 409)
      return true
    })
    await idle()
    const next = deferred()
    const running = scanCoordinator().admit(() => next.promise)
    tags.resolve()
    await refused
    next.resolve()
    await running
  }))
