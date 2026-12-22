import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProwlarrCoverage } from '../shared/contracts.js'
import { askProwlarrCoverage } from '../frontend/src/prowlarr-coverage.js'
import { fakePage } from './support/live-stream.js'

const COVERED: ProwlarrCoverage = { trackers: ['AB'], usenet: true }
const NOTHING: ProwlarrCoverage = { trackers: [], usenet: false }

function askWith({ hidden = false, answering = false }: { hidden?: boolean; answering?: boolean } = {}) {
  const page = fakePage({ hidden })
  const asked: string[][] = []
  const taken: ProwlarrCoverage[] = []
  const prowlarr = { answering }
  const stop = askProwlarrCoverage(['AB'], coverage => taken.push(coverage), {
    page: page.page,
    read: async trackers => {
      asked.push(trackers)
      if (!prowlarr.answering) throw new Error('Could not reach Prowlarr')
      return COVERED
    },
  })
  return { page, asked, taken, prowlarr, stop, settled: () => new Promise(resolve => setImmediate(resolve)) }
}

test('coverage counts as nothing after a failed read, and is asked again until Prowlarr answers', async () => {
  const { page, asked, taken, prowlarr, settled } = askWith()
  await settled()
  assert.deepEqual(taken, [NOTHING])
  prowlarr.answering = true
  page.run(5_000)
  await settled()
  assert.deepEqual(asked, [['AB'], ['AB']])
  assert.deepEqual(taken, [NOTHING, COVERED])
  assert.deepEqual(page.delays(), [], 'An answered read is not repeated')
  page.hide()
  page.show()
  await settled()
  assert.equal(asked.length, 2, 'Showing the tab again does not repeat it either')
})

test('during a long outage Prowlarr is asked less and less often, down to once every 5 minutes', async () => {
  const { page, settled } = askWith()
  const waits: number[] = []
  for (let failure = 0; failure < 9; failure++) {
    await settled()
    waits.push(...page.delays())
    page.runAll()
  }
  assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000])
})

test('a hidden tab asks nothing until it is shown', async () => {
  const opened = askWith({ hidden: true, answering: true })
  await opened.settled()
  assert.deepEqual(opened.asked, [])
  opened.page.show()
  await opened.settled()
  assert.deepEqual(opened.taken, [COVERED])

  const failing = askWith()
  await failing.settled()
  failing.page.hide()
  assert.deepEqual(failing.page.delays(), [], 'Hiding the tab ends the wait for the next try')
  failing.prowlarr.answering = true
  failing.page.show()
  await failing.settled()
  assert.deepEqual(failing.taken, [NOTHING, COVERED], 'Showing it asks at once')
})

test('once stopped, an answer or failure on its way is dropped and nothing is asked again', async () => {
  for (const answering of [true, false]) {
    const { page, asked, taken, stop, settled } = askWith({ answering })
    stop()
    await settled()
    assert.equal(asked.length, 1)
    assert.deepEqual(taken, [], 'The answer for the earlier configuration is not taken')
    assert.deepEqual(page.delays(), [])
    assert.equal(page.listening(), 0)
  }

  const waiting = askWith()
  await waiting.settled()
  waiting.stop()
  assert.deepEqual(waiting.page.delays(), [], 'A retry already waiting is given up')
  assert.equal(waiting.page.listening(), 0)

  const hidden = askWith({ hidden: true })
  hidden.stop()
  hidden.page.show()
  await hidden.settled()
  assert.deepEqual(hidden.asked, [], 'A first read waiting for the tab to be shown is given up')
})
