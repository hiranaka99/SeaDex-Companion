import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { createStatusStore } from '../frontend/src/status-store.js'
import type { Status } from '../shared/contracts.js'
import { createEventHub, statusChanges } from '../server/event-stream.js'
import { routeTable } from '../server/router.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { createScanRoutes, currentStatus } from '../server/scan-routes.js'
import { openEventStream } from './support/event-stream.js'
import { fakeLiveEvents } from './support/live-stream.js'

const REFUSED = 'SeaDex is unreachable'

async function serveFailingScans(t: TestContext, finished: () => Promise<void>): Promise<string> {
  createScanCoordinator()
  const fail = () =>
    scanCoordinator().admit(async scan => {
      scan.report({ error: null, message: 'Loading' })
      await finished()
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
  let finished = Promise.resolve()
  let answered = Promise.resolve()
  const baseUrl = await serveFailingScans(t, () => finished)
  const { page, events, stream } = fakeLiveEvents()
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: async () => (await fetch(`${baseUrl}/api/status`)).json() as Promise<Status>,
    startScan: async () => {
      const response = await fetch(`${baseUrl}/api/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      await answered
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
  let ended: string | undefined
  const passEventsUntil = async (reached: (status: Status) => boolean) => {
    for (;;) {
      const { event, data } = await live.next()
      const status = JSON.parse(data) as Status
      stream().send(event, status)
      if (reached(status)) return status
    }
  }
  const passEventsToTheEnd = async () => {
    const status = await passEventsUntil(({ running, scan_revision }) => !running && scan_revision !== ended)
    ended = status.scan_revision
  }
  await passEventsToTheEnd()
  await statuses.startScan()
  await passEventsToTheEnd()

  await statuses.startScan()
  await passEventsToTheEnd()
  assert.equal(shown, REFUSED, 'answered before the page hears of the scan, which is over by then')

  const answer = Promise.withResolvers<void>()
  answered = answer.promise
  const started = statuses.startScan()
  await passEventsToTheEnd()
  answer.resolve()
  await started
  assert.equal(shown, REFUSED, 'answered after the page heard the scan end')

  const finish = Promise.withResolvers<void>()
  finished = finish.promise
  const startAnswer = Promise.withResolvers<void>()
  answered = startAnswer.promise
  const running = statuses.startScan()
  await passEventsUntil(status => status.message === 'Loading')
  startAnswer.resolve()
  await running
  assert.equal(shown, 'Loading', 'answered while the scan runs')
  finish.resolve()
  await passEventsToTheEnd()
  assert.equal(shown, REFUSED)
})
