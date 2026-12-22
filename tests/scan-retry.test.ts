import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { createStatusStore } from '../frontend/src/status-store.js'
import type { Status } from '../shared/contracts.js'
import { createEventHub, statusChanges } from '../server/event-stream.js'
import { routeTable } from '../server/router.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { createScanRoutes, currentStatus } from '../server/scan-routes.js'
import { openEventStream } from './support/event-stream.js'
import { fakeLiveEvents } from './support/live-stream.js'

const REFUSED = 'SeaDex is unreachable'
// The hub waits up to 50 ms between two status events, so these scans end within one wait, near its end and past it.
const LENGTHS_MS = [0, 5, 45, 55, 80]
const ANSWER_DELAYS_MS = [0, 30, 90]

async function serveFailingScans(t: TestContext, length: () => number): Promise<string> {
  createScanCoordinator()
  const fail = () =>
    scanCoordinator().admit(async scan => {
      scan.report({ error: null, message: 'Loading' })
      const ms = length()
      if (ms) await pause(ms)
      scan.report({ error: REFUSED, message: 'Idle' })
    })!
  const routes = routeTable(createScanRoutes(fail))
  const hub = createEventHub({ snapshots: { status: currentStatus }, changes: { status: statusChanges } })
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://companion.test')
    if (url.pathname === '/api/events') return hub.open(request, response)
    void routes.match(request.method!, url.pathname)!.route.handle({ request, response, url, params: [] })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    hub.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    createScanCoordinator()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('a scan retried again and again always ends on its error, never on "Starting scan…"', async t => {
  let length = 0
  let answerDelay = 0
  const baseUrl = await serveFailingScans(t, () => length)
  const { page, events, stream } = fakeLiveEvents()
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: async () => (await fetch(`${baseUrl}/api/status`)).json() as Promise<Status>,
    startScan: async () => {
      const response = await fetch(`${baseUrl}/api/scan`, { method: 'POST' })
      await pause(answerDelay)
      return response.json() as Promise<{ ok: boolean; error?: string }>
    },
  })
  let shown = ''
  t.after(
    statuses.subscribeStatus({
      take: status => void (shown = status.running ? status.message : (status.error ?? 'Idle')),
      starting: () => void (shown = 'Starting scan…'),
    }),
  )
  const live = await openEventStream(`${baseUrl}/api/events`)
  t.after(() => live.close())
  stream().open()
  void (async () => {
    for (;;) {
      const { event, data } = await live.next(30_000)
      stream().send(event, JSON.parse(data))
    }
  })().catch(() => {})

  await statuses.startScan()
  for (answerDelay of ANSWER_DELAYS_MS)
    for (length of LENGTHS_MS) {
      while (scanCoordinator().scanning()) await pause(1)
      await statuses.startScan()
      const deadline = Date.now() + 2_000
      while ((shown !== REFUSED || scanCoordinator().scanning()) && Date.now() < deadline) await pause(5)
      assert.equal(shown, REFUSED, `a scan of ${length} ms, answered after ${answerDelay} ms, ends on its error`)
    }
})
