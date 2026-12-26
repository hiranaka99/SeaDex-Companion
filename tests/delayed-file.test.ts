import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelayedFile, settleJsonWrites } from '../server/persistence.js'

const SAVE_DELAY_MS = 30_000
const SAVE_RETRY_MS = 60_000

function delayedFile(t: TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'delayed-file-'))
  const path = join(directory, 'store.json')
  const state = { value: 0 }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const delayed = new DelayedFile(path, 'Test store', () => ({ value: state.value }))
  t.after(async () => {
    delayed.cancel()
    await settleJsonWrites()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return {
    delayed,
    directory,
    change(value: number) {
      state.value = value
      delayed.changed()
    },
    saved: (): number | undefined =>
      fs.existsSync(path) ? (JSON.parse(fs.readFileSync(path, 'utf8')) as { value: number }).value : undefined,
    /** Only a synchronous write goes through this name. */
    refuseSynchronousWrites: () => fs.mkdirSync(`${path}.tmp`),
    allowSynchronousWrites: () => fs.rmdirSync(`${path}.tmp`),
  }
}

test('changes are saved together, off the event loop, 30 seconds after the first', async t => {
  const file = delayedFile(t)
  file.refuseSynchronousWrites()
  file.change(1)
  t.mock.timers.tick(SAVE_DELAY_MS - 1)
  file.change(2)
  await settleJsonWrites()
  assert.equal(file.saved(), undefined)
  t.mock.timers.tick(1)
  await settleJsonWrites()
  assert.equal(file.saved(), 2)
  file.allowSynchronousWrites()
  assert.deepEqual(fs.readdirSync(file.directory), ['store.json'])
})

test('a change made while a save is under way is saved by the next one', async t => {
  const file = delayedFile(t)
  file.change(1)
  t.mock.timers.tick(SAVE_DELAY_MS)
  file.change(2)
  await settleJsonWrites()
  assert.equal(file.saved(), 1)
  t.mock.timers.tick(SAVE_DELAY_MS)
  await settleJsonWrites()
  assert.equal(file.saved(), 2)
})

test('a flush during a background save writes at once and is not overwritten', async t => {
  const file = delayedFile(t)
  file.change(1)
  t.mock.timers.tick(SAVE_DELAY_MS)
  assert.equal(file.delayed.flush(), true)
  assert.equal(file.saved(), 1, 'the save under way does not count as done')
  file.change(2)
  t.mock.timers.tick(SAVE_DELAY_MS)
  file.change(3)
  assert.equal(file.delayed.flush(), true)
  assert.equal(file.saved(), 3)
  await settleJsonWrites()
  assert.equal(file.saved(), 3)
  assert.deepEqual(fs.readdirSync(file.directory), ['store.json'])
})

test('a cancelled save never lands', async t => {
  const file = delayedFile(t)
  file.change(1)
  t.mock.timers.tick(SAVE_DELAY_MS)
  file.delayed.cancel()
  await settleJsonWrites()
  assert.deepEqual(fs.readdirSync(file.directory), [])
  assert.equal(file.delayed.flush(), true)
  assert.equal(file.saved(), undefined, 'nothing is left to save')
})

test('a flush that fails keeps the previous file and is tried again', async t => {
  const file = delayedFile(t)
  file.change(1)
  assert.equal(file.delayed.flush(), true)
  file.change(2)
  file.refuseSynchronousWrites()
  assert.equal(file.delayed.flush(), false)
  assert.equal(file.saved(), 1)
  file.allowSynchronousWrites()
  t.mock.timers.tick(SAVE_RETRY_MS)
  await settleJsonWrites()
  assert.equal(file.saved(), 2)
})
