import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test, type TestContext } from 'node:test'
import { getUpdateStatus, installUpdate } from '../frontend/src/api.js'
import { runInstall } from '../frontend/src/update-install.js'
import type { InstallRun, UpdateFailure, UpdateStatus } from '../shared/update-contracts.js'

const running: UpdateStatus = { current: '1.0.0', image: '1.0.0', managed: true, last_failure: null, install_run: null }
const updated: UpdateStatus = { ...running, current: '2.0.0' }
const failure: UpdateFailure = { version: '2.0.0', restored: '1.0.0', reason: 'did not start', at: 'now' }

type Run = { state: 'installing' } | { state: 'restarting'; version: string } | { state: 'failed'; message: string }
type Answer = 'dropped' | 'gateway timeout' | { status: number; body: unknown }

/** What the browser meets at each request for the status, two seconds apart; the last one repeats. */
type Polled = Run | UpdateStatus | 'unreachable'

async function install(t: TestContext, answer: Answer, polled: Polled[], from = running) {
  let attempt = ''
  let clock = 0
  let polls = 0
  const steps: string[] = []
  const reply = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://companion.test')
    if (url.pathname === '/api/update/install') {
      attempt = url.searchParams.get('attempt')!
      if (answer === 'dropped') response.destroy()
      else if (answer === 'gateway timeout') response.writeHead(504).end('<html>504 Gateway Time-out</html>')
      else reply(response, answer.status, answer.body)
      return
    }
    const found = polled[Math.min(polls++, polled.length - 1)]
    if (found === 'unreachable') response.destroy()
    else if ('state' in found)
      reply(response, 200, { ...from, install_run: { ...found, attempt } satisfies InstallRun })
    else reply(response, 200, found)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const original = globalThis.fetch
  const { port } = server.address() as AddressInfo
  globalThis.fetch = (input, init) => original(new URL(String(input), `http://127.0.0.1:${port}`), init)
  t.after(() => {
    globalThis.fetch = original
    server.closeAllConnections()
    server.close()
  })
  const outcome = await runInstall(
    from,
    {
      install: installUpdate,
      readStatus: getUpdateStatus,
      wait: async milliseconds => void (clock += milliseconds),
      now: () => clock,
    },
    version => steps.push(`restarting into ${version}`),
  )
  return { outcome, steps, polls, seconds: clock / 1000 }
}

const accepted: Answer = { status: 202, body: { ok: true, version: '2.0.0', restarting: true } }
const installing: Run = { state: 'installing' }
const restarting: Run = { state: 'restarting', version: '2.0.0' }

test('an answered install follows the restart into the new version', async t => {
  const { outcome, steps } = await install(t, accepted, [restarting, 'unreachable', updated])
  assert.deepEqual([outcome, steps], [{ updated: '2.0.0' }, ['restarting into 2.0.0']])
})

test('a refusal is shown at once, whatever its status', async t => {
  for (const [status, error] of [
    [409, 'Wait for the current scan to finish before updating'],
    [502, 'Could not download the update: timed out'],
  ] as const) {
    const { outcome, polls } = await install(t, { status, body: { error } }, [installing])
    assert.deepEqual([outcome, polls], [{ title: 'Update not applied', message: error }, 0])
  }
})

describe('a connection lost while the update installs', () => {
  test('waits for the install, however long, and follows the restart', async t => {
    for (const answer of ['dropped', 'gateway timeout'] as const) {
      const long = Array<Polled>(200).fill(installing)
      const { outcome, steps } = await install(t, answer, [...long, 'unreachable', installing, restarting, updated])
      assert.deepEqual([outcome, steps], [{ updated: '2.0.0' }, ['restarting into 2.0.0']])
    }
  })

  test('finds the new version also when it saw nothing of the restart', async t => {
    assert.deepEqual((await install(t, 'dropped', ['unreachable', updated])).outcome, { updated: '2.0.0' })
  })

  test('says why when the server gives the install up', async t => {
    const failed: Run = { state: 'failed', message: 'The downloaded update did not match its checksum' }
    const { outcome } = await install(t, 'gateway timeout', [installing, failed])
    assert.deepEqual(outcome, { title: 'Update not applied', message: failed.message })
  })

  test('says that the new version did not start, but not for a failure known before', async t => {
    const returned = { ...running, last_failure: failure }
    const { outcome } = await install(t, 'dropped', ['unreachable', returned])
    assert.deepEqual(outcome, {
      title: 'Update not applied',
      message: 'v2.0.0 did not start, so SeaDex Companion returned to v1.0.0. The Server log has details.',
    })
    const again = await install(t, 'dropped', [installing, returned], returned)
    assert.match((again.outcome as { message: string }).message, /still runs v1\.0\.0/)
  })

  test("says that nothing was installed when the server knows only another browser's install", async t => {
    const other: UpdateStatus = {
      ...running,
      install_run: { attempt: 'another', state: 'failed', message: 'The disk is full' },
    }
    for (const status of [running, other]) {
      const { outcome, seconds } = await install(t, 'dropped', [status])
      assert.deepEqual(outcome, {
        title: 'Update not applied',
        message: 'SeaDex Companion still runs v1.0.0 and is not installing an update. Try again.',
      })
      assert.equal(seconds, 2)
    }
  })

  test('does not claim the update failed when the server stays away', async t => {
    const unknown = await install(t, 'dropped', ['unreachable'])
    assert.equal((unknown.outcome as { title: string }).title, 'Update not confirmed')
    const away = await install(t, 'dropped', [restarting, 'unreachable'])
    assert.equal((away.outcome as { title: string }).title, 'Restart not finished')
    assert.ok(away.seconds >= 180 && away.seconds < 190)
  })
})
