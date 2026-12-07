import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { forEachBounded } from '../server/concurrency.js'

test('a failing item rejects the run only once the items already running have settled, and starts no other', async () => {
  const started: string[] = []
  const settled: string[] = []
  const slow = Promise.withResolvers<void>()
  let rejected = false
  const run = forEachBounded(['slow', 'fails', 'later'], 2, async item => {
    started.push(item)
    if (item === 'fails') throw new Error('broken')
    if (item === 'slow') await slow.promise
    settled.push(item)
  }).catch((error: unknown) => {
    rejected = true
    throw error
  })
  await nextTurn()
  assert.equal(rejected, false, 'the run waits for the item still running')
  slow.resolve()
  await assert.rejects(run, /broken/)
  assert.deepEqual(settled, ['slow'])
  assert.deepEqual(started, ['slow', 'fails'], 'no item starts after one failed')
})
