import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TitleFiles } from '../shared/contracts.js'
import { createTitleFilesCache } from '../frontend/src/title-files.js'

// The browser's title manifests, kept per results revision and library key, against a scripted server.

/** A server whose answers wait until the test settles them, recording every request. */
function scriptedServer() {
  const asked: { libraryKey: string; signal: AbortSignal; settle: (answer: TitleFiles | Error) => void }[] = []
  const fetchFiles = (libraryKey: string, signal: AbortSignal) =>
    new Promise<TitleFiles>((resolve, reject) => {
      asked.push({
        libraryKey,
        signal,
        settle: answer => (answer instanceof Error ? reject(answer) : resolve(answer)),
      })
    })
  return { asked, fetchFiles }
}

const manifest = (libraryKey: string, revision: string): TitleFiles => ({
  library_key: libraryKey,
  results_revision: revision,
  seasons: [],
})

/** Lets settled requests reach the cache. */
const turn = () => new Promise(resolve => setImmediate(resolve))

test('a title is asked for once while its request is on its way, and its answer is reused while the revision holds', async () => {
  const server = scriptedServer()
  const cache = createTitleFilesCache(server.fetchFiles)
  let notified = 0
  cache.subscribe(() => notified++)
  cache.setRevision('r1')
  assert.equal(cache.get('Sonarr:1'), undefined)
  cache.load('Sonarr:1')
  cache.load('Sonarr:1')
  assert.equal(server.asked.length, 1, 'One request at a time')
  assert.deepEqual(cache.get('Sonarr:1'), { state: 'loading' })
  assert.equal(notified, 1)

  server.asked[0].settle(manifest('Sonarr:1', 'r1'))
  await turn()
  const held = cache.get('Sonarr:1')
  assert.deepEqual(held, { state: 'ready', files: manifest('Sonarr:1', 'r1') })
  assert.equal(notified, 2)
  cache.load('Sonarr:1')
  cache.setRevision('r1')
  assert.equal(server.asked.length, 1, 'The manifest is reused while the revision holds')
  assert.equal(cache.get('Sonarr:1'), held, 'The same object until it changes')
})

test('a new results revision forgets every manifest, stops their requests, and asks again', async () => {
  const server = scriptedServer()
  const cache = createTitleFilesCache(server.fetchFiles)
  cache.setRevision('r1')
  cache.load('Sonarr:1')
  server.asked[0].settle(manifest('Sonarr:1', 'r1'))
  cache.load('Sonarr:2')
  await turn()

  let notified = 0
  cache.subscribe(() => notified++)
  cache.setRevision('r2')
  assert.equal(notified, 1)
  assert.equal(cache.get('Sonarr:1'), undefined, 'No stale manifest is shown')
  assert.equal(server.asked[1].signal.aborted, true, 'A request of the old revision is stopped')
  server.asked[1].settle(manifest('Sonarr:2', 'r1'))
  await turn()
  assert.equal(cache.get('Sonarr:2'), undefined, 'An answer for the old revision is dropped')

  cache.load('Sonarr:1')
  assert.equal(server.asked.length, 3, 'The title is asked for again')
  assert.equal(server.asked[2].libraryKey, 'Sonarr:1')
})

test('a failed request stays failed until it is retried', async () => {
  const server = scriptedServer()
  const cache = createTitleFilesCache(server.fetchFiles)
  cache.setRevision('r1')
  cache.load('Sonarr:1')
  server.asked[0].settle(new Error('Request failed (503)'))
  await turn()
  assert.deepEqual(cache.get('Sonarr:1'), { state: 'failed', error: 'Request failed (503)' })
  cache.load('Sonarr:1')
  assert.equal(server.asked.length, 1, 'Loading does not ask again on its own')
  cache.retry('Sonarr:1')
  assert.equal(server.asked.length, 2)
  assert.deepEqual(cache.get('Sonarr:1'), { state: 'loading' })
  server.asked[1].settle(manifest('Sonarr:1', 'r1'))
  await turn()
  assert.equal(cache.get('Sonarr:1')?.state, 'ready')
  cache.retry('Sonarr:1')
  assert.equal(server.asked.length, 2, 'A held manifest is not asked for again')
})
