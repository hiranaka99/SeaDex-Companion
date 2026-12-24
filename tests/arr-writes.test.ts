import assert from 'node:assert/strict'
import { test } from 'node:test'
import { arrWrite, editTitles, runArrWriters, type ArrWriteInput, type ArrWriter } from '../server/arr-writes.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { recentLog } from '../server/logging.js'
import type { ArrInstance } from '../shared/arr-instances.js'

const input: ArrWriteInput = { items: [], outOfScope: [], results: [], sourceErrors: {} }

const sonarr = { id: 'sonarr', kind: 'sonarr', arr: 'Sonarr', name: 'Sonarr 4K', key: 'secret' } as ArrInstance

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
}

async function withFetch<T>(handler: typeof fetch, action: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = handler
  try {
    return await action()
  } finally {
    globalThis.fetch = original
  }
}

test('the Sonarr and Radarr writers run one after the other, in order', async () => {
  const first = deferred()
  const events: string[] = []
  const writers: ArrWriter[] = [
    {
      name: 'First writes',
      write: async () => {
        events.push('first')
        await first.promise
        events.push('first done')
      },
    },
    {
      name: 'Second writes',
      write: async () => {
        events.push('second')
      },
    },
  ]
  const done = runArrWriters(writers, DEFAULT_CONFIG, input, new AbortController().signal)
  await settle()
  assert.deepEqual(events, ['first'], 'The second writer waits for the first')
  first.resolve()
  await done
  assert.deepEqual(events, ['first', 'first done', 'second'])
})

test('a failed writer is logged and the next one still runs', async () => {
  const ran: string[] = []
  await runArrWriters(
    [
      {
        name: 'Failing writes',
        write: async () => {
          throw new Error('Sonarr rejected it')
        },
      },
      { name: 'Later writes', write: async () => void ran.push('later') },
    ],
    DEFAULT_CONFIG,
    input,
    new AbortController().signal,
  )
  assert.deepEqual(ran, ['later'])
  assert.ok(recentLog().lines.some(line => line.includes('Failing writes could not be written: Sonarr rejected it')))
})

test('a cancelled scan stops its writers, and the ones not started yet never run', async () => {
  const controller = new AbortController()
  const ran: string[] = []
  await runArrWriters(
    [
      {
        name: 'Cut-off writes',
        write: async () => {
          controller.abort()
          throw new DOMException('Scan cancelled', 'AbortError')
        },
      },
      { name: 'Unstarted writes', write: async () => void ran.push('unstarted') },
    ],
    DEFAULT_CONFIG,
    input,
    controller.signal,
  )
  assert.deepEqual(ran, [])
  const lines = recentLog().lines
  assert.ok(lines.some(line => line.includes('Cut-off writes were cancelled')))
  assert.ok(lines.some(line => line.includes('Unstarted writes were cancelled')))
})

test('a write sends its body with the API key, and a rejection names the instance and route', async () => {
  const sent: { method?: string; key?: string | null; body?: unknown }[] = []
  const answer = await withFetch(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        method: init?.method,
        key: new Headers(init?.headers).get('X-Api-Key'),
        body: JSON.parse(String(init?.body)),
      })
      return Response.json({ id: 7 })
    },
    () => arrWrite(sonarr, 'http://sonarr/api/v3/tag', 'POST', { label: 'seadex-best' }),
  )
  assert.deepEqual(answer, { id: 7 })
  assert.deepEqual(sent, [{ method: 'POST', key: 'secret', body: { label: 'seadex-best' } }])
  const empty = await withFetch(
    async () => new Response(null, { status: 202 }),
    () => arrWrite(sonarr, 'http://sonarr/api/v3/series/1', 'PUT', {}),
  )
  assert.deepEqual(empty, {}, 'A write answered without a body reads as an empty object')
  await assert.rejects(
    withFetch(
      async () => new Response('nope', { status: 500 }),
      () => arrWrite(sonarr, 'http://sonarr/api/v3/series/1', 'PUT', {}),
    ),
    /Sonarr 4K rejected PUT \/api\/v3\/series\/1 \(HTTP 500/,
  )
})

test('titles deleted since they were read are left out of an edit, and any other rejection is not repeated', async () => {
  const edit = async (known: number[], rejection: number) => {
    const calls: string[] = []
    const written: number[] = []
    const fake = async (url: RequestInfo | URL, init?: RequestInit) => {
      const { seriesIds: ids } = JSON.parse(String(init?.body ?? '{}')) as { seriesIds?: number[] }
      calls.push(ids ? `PUT ${ids.join(',')}` : `GET ${new URL(String(url)).pathname}`)
      if (!ids) return Response.json(known.map(id => ({ id })))
      return ids.every(id => known.includes(id)) && rejection === 500
        ? Response.json([])
        : new Response('nope', { status: rejection })
    }
    const error = await withFetch(fake, () =>
      editTitles(sonarr, 'http://sonarr/api/v3', [1, 2, 3], { tags: [5], applyTags: 'add' }, ids =>
        written.push(...ids),
      ).then(
        () => '',
        (reason: unknown) => String(reason),
      ),
    )
    return { calls, written, error }
  }
  assert.deepEqual(await edit([1, 3], 500), {
    calls: ['PUT 1,2,3', 'GET /api/v3/series', 'PUT 1,3'],
    written: [1, 3],
    error: '',
  })
  const refused = await edit([1, 2, 3], 401)
  assert.deepEqual([refused.calls, refused.written], [['PUT 1,2,3'], []])
  assert.match(refused.error, /rejected PUT \/api\/v3\/series\/editor \(HTTP 401/)
})
