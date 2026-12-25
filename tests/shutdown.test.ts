import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { arrWebhookEvent } from '../server/arr-webhook-events.js'
import { flushState } from '../server/index.js'
import { RESTART_EXIT_CODE } from '../server/launcher.js'
import { DATA_DIR } from '../server/paths.js'
import { writeJsonAtomicAsync } from '../server/persistence.js'
import { createScanCoordinator } from '../server/scan-coordinator.js'
import { shutDown, type ShutdownSteps } from '../server/shutdown.js'

async function shutdownOutcome(
  steps: Partial<ShutdownSteps> & Pick<ShutdownSteps, 'flush'>,
  restart = false,
): Promise<number> {
  const exited = Promise.withResolvers<number>()
  const alive = setInterval(() => undefined, 1_000)
  try {
    shutDown({ close: done => done(), exit: code => exited.resolve(code), ...steps }, restart)
    return await exited.promise
  } finally {
    clearInterval(alive)
  }
}

test('a graceful shutdown lands the background writes asked for before it, then flushes, then exits', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'seadex-shutdown-'))
  try {
    const file = join(directory, 'store.json')
    const big = { rows: Array.from({ length: 20_000 }, (_, row) => `row ${row}`) }
    void writeJsonAtomicAsync(file, big)
    let seen: unknown
    const code = await shutdownOutcome({
      flush: () => {
        seen = JSON.parse(readFileSync(file, 'utf8'))
        return true
      },
    })
    assert.deepEqual(seen, big, 'The background write landed before the flushes ran')
    assert.equal(code, 0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a shutdown whose background writes outlast its deadline still flushes before it exits as failed', async () => {
  let flushes = 0
  const code = await shutdownOutcome({
    settle: () => new Promise(() => undefined),
    deadline: 20,
    flush: () => {
      flushes += 1
      return true
    },
  })
  assert.equal(flushes, 1)
  assert.equal(code, 1)
})

test('a restart exits with the launcher restart code, and a failed flush fails any other shutdown', async () => {
  assert.equal(await shutdownOutcome({ flush: () => false }, true), RESTART_EXIT_CODE)
  assert.equal(await shutdownOutcome({ flush: () => false }), 1)
})

test('a restart carries over the scans webhooks asked for', async t => {
  t.after(() => {
    createScanCoordinator()
    rmSync(join(DATA_DIR, 'scan_schedule_state.json'), { force: true })
  })
  createScanCoordinator().queueWebhook(arrWebhookEvent('radarr', 'MovieAdded'), 21)
  await shutdownOutcome({ flush: () => flushState({ flush: () => true }) }, true)
  const restarted = createScanCoordinator()
  assert.equal(restarted.statusFields().webhook_scan.queued, false)
  restarted.restoreSchedule(null)
  const { queued, sources } = restarted.statusFields().webhook_scan
  assert.deepEqual({ queued, sources }, { queued: true, sources: ['radarr'] })
})
