import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DownloadSpaceLocation, getDownloadSpace } from '../frontend/src/api.js'
import { downloadSpaceCache } from '../frontend/src/download-space.js'
import { fakeStatusFeed } from './support/live-stream.js'

const LOCATIONS: DownloadSpaceLocation[] = [
  { client: 'qbittorrent', label: 'Sonarr category', free_bytes: 5_000_000_000 },
  { client: 'sabnzbd', label: 'Completed folder', free_bytes: 9_000_000_000 },
]

/** Answers every free-space read with `LOCATIONS` (or a failure while `failing`) and counts them. */
async function withSpaceRoute(
  run: (route: { requests: () => number; fail: (on: boolean) => void; read: typeof getDownloadSpace }) => Promise<void>,
) {
  let requests = 0
  let failing = false
  const read = async () => {
    requests += 1
    if (failing) throw new Error('qBittorrent is unreachable')
    return { ok: true, locations: LOCATIONS }
  }
  await run({ requests: () => requests, fail: on => (failing = on), read })
}

/** A clock the test moves by hand. */
function manualClock() {
  let now = 1_000_000
  return { now: () => now, advance: (ms: number) => (now += ms) }
}

test('repeated Library visits within a minute read free space once', async () => {
  await withSpaceRoute(async ({ requests, read }) => {
    const clock = manualClock()
    const space = downloadSpaceCache({ now: clock.now, statuses: fakeStatusFeed(), read })
    assert.deepEqual(await space.read(), LOCATIONS)
    clock.advance(20_000)
    assert.deepEqual(await space.read(), LOCATIONS)
    clock.advance(39_000)
    assert.deepEqual(await space.read(), LOCATIONS)
    assert.equal(requests(), 1, 'Switching back to the Library within 60 seconds reuses the free space already read')
  })
})

test('free space read a minute ago or more is read again', async () => {
  await withSpaceRoute(async ({ requests, read }) => {
    const clock = manualClock()
    const space = downloadSpaceCache({ now: clock.now, statuses: fakeStatusFeed(), read })
    await space.read()
    clock.advance(60_000)
    await space.read()
    assert.equal(requests(), 2, 'The cached answer expires after 60 seconds')
    clock.advance(59_999)
    await space.read()
    assert.equal(requests(), 2, 'The fresh answer is reused for the next minute')
  })
})

test('a failed read is not reused, and concurrent asks share one read', async () => {
  await withSpaceRoute(async ({ requests, fail, read }) => {
    const clock = manualClock()
    const space = downloadSpaceCache({ now: clock.now, statuses: fakeStatusFeed(), read })
    fail(true)
    await assert.rejects(space.read(), /qBittorrent is unreachable/)
    fail(false)
    assert.deepEqual(await space.read(), LOCATIONS, 'The next visit asks again after a failure')
    assert.equal(requests(), 2)
    clock.advance(60_000)
    const [first, second] = await Promise.all([space.read(), space.read()])
    assert.deepEqual([first, second], [LOCATIONS, LOCATIONS])
    assert.equal(requests(), 3, 'Two asks while one read is on its way share it')
  })
})

test('a saved configuration makes the next visit read free space again', async () => {
  await withSpaceRoute(async ({ requests, read }) => {
    const space = downloadSpaceCache({ now: manualClock().now, statuses: fakeStatusFeed(), read })
    await space.read()
    space.invalidate()
    await space.read()
    await space.read()
    assert.equal(requests(), 2, 'One fresh read after the invalidation, then reused')
    // A read on its way when the change happened answers for the state before it, so it is not kept.
    space.invalidate()
    const before = space.read()
    space.invalidate()
    assert.deepEqual(await before, LOCATIONS, 'The dropped read still answers the visit it was made for')
    await space.read()
    assert.equal(requests(), 4, 'The next visit reads again')
  })
})

test('a scan completed in any tab, seen as a new last run in the status, reads free space again', async () => {
  await withSpaceRoute(async ({ requests, read }) => {
    const status = fakeStatusFeed()
    const space = downloadSpaceCache({ now: manualClock().now, statuses: status, read })
    status.report({ last_run: '2026-12-01T10:00:00.000Z' })
    await space.read()
    status.report({ last_run: '2026-12-01T10:00:00.000Z', running: true })
    await space.read()
    assert.equal(requests(), 1, 'A scan running changes no destination yet')
    status.report({ last_run: '2026-12-01T11:00:00.000Z' })
    await space.read()
    assert.equal(requests(), 2, 'A scan finished reads again')
  })
})

test('a download completing or being removed, seen as a new finished revision in the status, reads free space again', async () => {
  await withSpaceRoute(async ({ requests, read }) => {
    const status = fakeStatusFeed()
    const space = downloadSpaceCache({ now: manualClock().now, statuses: status, read })
    status.report({ active_downloads: { count: 1, revision: 'boot:4', finished: 'boot:1' } })
    await space.read()
    status.report({ active_downloads: { count: 1, revision: 'boot:4', finished: 'boot:1' } })
    status.report({})
    await space.read()
    assert.equal(requests(), 1, 'The same revisions, or a status without them, keep the cached answer')
    status.report({ active_downloads: { count: 0, revision: 'boot:5', finished: 'boot:2' } })
    await space.read()
    assert.equal(requests(), 2, 'A download completing or removed reads again')
    await space.read()
    assert.equal(requests(), 2)
  })
})

test('a download sent or changing phase on its way keeps the free space read', async () => {
  await withSpaceRoute(async ({ requests, read }) => {
    const status = fakeStatusFeed()
    const space = downloadSpaceCache({ now: manualClock().now, statuses: status, read })
    status.report({ active_downloads: { count: 0, revision: 'boot:4', finished: 'boot:1' } })
    await space.read()
    status.report({ active_downloads: { count: 1, revision: 'boot:5', finished: 'boot:1' } })
    status.report({ active_downloads: { count: 1, revision: 'boot:6', finished: 'boot:1' } })
    status.report({ active_downloads: { count: 0, revision: 'boot:7', finished: 'boot:1' } })
    await space.read()
    assert.equal(requests(), 1, 'Sending, downloading and pausing change the free space of no destination')
  })
})
