import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { RESTART_EXIT_CODE } from '../server/launcher.js'
import { writeJsonAtomicAsync } from '../server/persistence.js'
import { shutdownOutcome } from './support/shutdown.js'
import { temporaryDirectory } from './support/temporary-directory.js'

test('a graceful shutdown lands the background writes asked for before it, then flushes, then exits', async t => {
  const directory = temporaryDirectory(t)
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
