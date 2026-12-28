import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import {
  SabnzbdAmbiguousError,
  SabnzbdError,
  sabAddNzb,
  sabDeleteJobs,
  sabDiskSpace,
  sabEndpointId,
  sabMissingCategories,
  sabFindJobsByName,
  sabSubmissionName,
  sabHistoryJobs,
  sabPauseJob,
  sabQueueJobs,
  sabResumeJob,
  sabTestConnection,
  type SabnzbdSettings,
} from '../server/sabnzbd.js'

const settings: SabnzbdSettings = { apiUrl: 'http://sab.test/api', apiKey: 'sekret-key-9f3c' }
const nzoId = 'SABnzbd_nzo_test01'
const nzbBytes = new Uint8Array([0x3c, 0x3f, 0x78, 0x6d, 0x6c, 0x20, 0x76, 0x65, 0x72])

interface FetchCall {
  url: URL
  init: RequestInit
}

function recordingFetch(respond: (url: URL, index: number) => Response): {
  fetchImpl: typeof fetch
  calls: FetchCall[]
} {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    calls.push({ url, init: init ?? {} })
    return respond(url, calls.length - 1)
  }) as typeof fetch
  return { fetchImpl, calls }
}

function heldFetch(expected: number, respond: (url: URL) => Response): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const held: (() => void)[] = []
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    calls.push({ url, init: init ?? {} })
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`only ${calls.length} of ${expected} requests were open at once`)),
        500,
      )
      held.push(() => {
        clearTimeout(timer)
        resolve(respond(url))
      })
      if (held.length === expected) for (const release of held.reverse()) release()
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}

function queueResponse(slots: unknown[], extra: Record<string, unknown> = {}): Response {
  return Response.json({ queue: { slots, ...extra } })
}

function historyResponse(slots: unknown[]): Response {
  return Response.json({ history: { slots } })
}

function isPlainSabError(error: unknown): boolean {
  return error instanceof SabnzbdError && !(error instanceof SabnzbdAmbiguousError)
}

describe('sabTestConnection', () => {
  test('reads the version without a key then proves the key with a targeted queue probe', async () => {
    const { fetchImpl, calls } = recordingFetch(url =>
      url.searchParams.get('mode') === 'version' ? Response.json({ version: '5.1.3' }) : queueResponse([]),
    )

    assert.deepEqual(await sabTestConnection(settings, fetchImpl), { version: '5.1.3' })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].url.searchParams.get('mode'), 'version')
    assert.equal(calls[0].url.searchParams.get('apikey'), null)
    assert.equal(calls[0].url.searchParams.get('output'), 'json')
    assert.equal(calls[1].url.searchParams.get('mode'), 'queue')
    assert.equal(calls[1].url.searchParams.get('apikey'), settings.apiKey)
    assert.equal(calls[1].url.searchParams.get('limit'), '1')
    assert.ok(calls.every(call => call.url.searchParams.get('mode') !== 'addurl' && call.init.method !== 'POST'))
  })

  test('a refusal is told apart by who gives it: SABnzbd in plain text or with nothing, a proxy with a page', async () => {
    const version = () => Response.json({ version: '5.1.3' })
    const refused = (body: string) => () => new Response(body, { status: 403 })
    const hostname = 'Access denied - Hostname verification failed: https://sabnzbd.org/hostname-check'
    const cases: [version: () => Response, queue: () => Response, message: string | RegExp][] = [
      [version, refused('API Key Incorrect'), /full API key \(not the NZB add-only key\)/],
      [version, refused(''), /full API key \(not the NZB add-only key\)/],
      [version, refused('<html><h1>403 Forbidden</h1></html>'), 'SABnzbd API key check failed (HTTP 403)'],
      [refused(hostname), refused(hostname), `SABnzbd refused the connection: ${hostname}`],
      [refused(''), refused(''), 'SABnzbd version check failed (HTTP 403)'],
    ]
    for (const [versionAnswer, queueAnswer, message] of cases) {
      const { fetchImpl } = recordingFetch(url =>
        url.searchParams.get('mode') === 'version' ? versionAnswer() : queueAnswer(),
      )
      await assert.rejects(sabTestConnection(settings, fetchImpl), { message })
    }
  })

  test('a redirect is not followed, and the error names the address to enter without the API key', async () => {
    const redirect = (location: string) =>
      recordingFetch(url => new Response(null, { status: 301, headers: { Location: `${location}${url.search}` } }))
    const moved = redirect('https://sab.example/sabnzbd/api')
    await assert.rejects(sabTestConnection(settings, moved.fetchImpl), {
      message: 'SABnzbd redirects to https://sab.example/sabnzbd. Enter that address as its Server URL.',
    })
    assert.ok(moved.calls.every(({ init }) => init.redirect === 'manual'))
    const signIn = redirect('/login')
    await assert.rejects(sabTestConnection(settings, signIn.fetchImpl), {
      message: 'SABnzbd redirects to http://sab.test/login',
    })
    await assert.rejects(sabAddNzb(settings, nzbBytes, 'Show', 'anime', moved.fetchImpl), isPlainSabError)
  })

  test('an HTML page with status 200 is an error, not a connection', async () => {
    const { fetchImpl } = recordingFetch(() => new Response('<html><body>SABnzbd</body></html>', { status: 200 }))
    await assert.rejects(sabTestConnection(settings, fetchImpl), isPlainSabError)
  })
})

describe('sabAddNzb', () => {
  test('submits exact multipart fields with the NZB bytes, key only in the query', async () => {
    const { fetchImpl, calls } = recordingFetch(() => Response.json({ status: true, nzo_ids: [nzoId] }))
    const ids = await sabAddNzb(settings, nzbBytes, 'Show S01 [1080p]', 'sonarr-anime', fetchImpl)
    assert.deepEqual(ids, [nzoId])
    assert.equal(calls.length, 1)
    const { url, init } = calls[0]
    assert.equal(init.method, 'POST')
    assert.equal(url.pathname, '/api')
    assert.equal(url.searchParams.get('apikey'), settings.apiKey)
    assert.equal(url.searchParams.getAll('apikey').length, 1)
    assert.equal(url.searchParams.get('output'), 'json')
    assert.equal(url.searchParams.get('mode'), null)
    const form = init.body as FormData
    assert.ok(form instanceof FormData)
    assert.equal(form.get('mode'), 'addfile')
    assert.equal(form.get('nzbname'), 'Show S01 [1080p]')
    assert.equal(form.get('cat'), 'sonarr-anime')
    assert.equal(form.get('pp'), '-1')
    assert.equal(form.get('apikey'), null)
    const file = form.get('name')
    assert.ok(file instanceof Blob)
    assert.equal(file.name, 'download.nzb')
    assert.equal(file.type, 'application/x-nzb+xml')
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), nzbBytes)
    assert.ok(init.signal instanceof AbortSignal)
  })

  test('accepted submissions without usable native IDs remain ambiguous', async () => {
    for (const body of [
      { status: true },
      { status: true, nzo_ids: [] },
      { status: true, nzo_ids: [''] },
      { status: true, nzo_ids: ['   '] },
      { status: true, nzo_ids: 'oops' },
      { status: true, nzo_ids: [nzoId, null] },
    ]) {
      const { fetchImpl, calls } = recordingFetch(() => Response.json(body))
      await assert.rejects(
        sabAddNzb(settings, nzbBytes, 'name', 'cat', fetchImpl),
        (error: unknown) => error instanceof SabnzbdAmbiguousError,
        `body ${JSON.stringify(body)}`,
      )
      assert.equal(calls.length, 1)
    }
  })

  test('an acceptance response with an HTTP failure or error cannot prove rejection', async () => {
    for (const response of [
      Response.json({ status: true }, { status: 500 }),
      Response.json({ status: true, nzo_ids: [nzoId], error: 'conflicting response' }),
    ]) {
      const { fetchImpl } = recordingFetch(() => response)
      await assert.rejects(
        sabAddNzb(settings, nzbBytes, 'name', 'cat', fetchImpl),
        (error: unknown) => error instanceof SabnzbdAmbiguousError,
      )
    }
  })

  test('HTML rejection text is stripped, collapsed and bounded, without the API key it repeats', async () => {
    const { fetchImpl } = recordingFetch(() =>
      Response.json({ status: false, error: `<b>bad\n\n key ${settings.apiKey}</b>  ${'x'.repeat(500)}` }),
    )
    await assert.rejects(sabAddNzb(settings, nzbBytes, 'name', 'cat', fetchImpl), (error: unknown) => {
      assert.ok(isPlainSabError(error))
      assert.match((error as Error).message, /bad key \[redacted\] x/)
      assert.ok(!(error as Error).message.includes(settings.apiKey))
      assert.ok(!(error as Error).message.includes('<'))
      assert.ok(!(error as Error).message.includes('\n'))
      assert.ok((error as Error).message.length <= 300)
      return true
    })
  })

  test('a send that was certainly refused fails plainly with the reason', async () => {
    const answers: [answer: Response, message: RegExp][] = [
      [new Response('API Key Incorrect', { status: 403 }), /rejected the NZB submission: API Key Incorrect$/],
      [new Response(`no ${settings.apiKey}`, { status: 401 }), /: no \[redacted\]$/],
      [new Response('<html>nginx</html>', { status: 413 }), /too large \(HTTP 413\)$/],
      [new Response('<html>nginx</html>', { status: 404 }), /failed \(HTTP 404\)$/],
    ]
    for (const [answer, message] of answers) {
      const { fetchImpl } = recordingFetch(() => answer)
      await assert.rejects(sabAddNzb(settings, nzbBytes, 'name', 'cat', fetchImpl), (error: unknown) => {
        assert.ok(isPlainSabError(error))
        assert.match((error as Error).message, message)
        return true
      })
    }
  })

  test('a connection that never opened sent nothing, so the send fails plainly', async () => {
    const attempt = (code: string, syscall?: string) => Object.assign(new Error(code), { code, syscall })
    for (const [cause, code] of [
      [attempt('EAI_AGAIN', 'getaddrinfo'), 'EAI_AGAIN'],
      [attempt('UND_ERR_CONNECT_TIMEOUT'), 'UND_ERR_CONNECT_TIMEOUT'],
      [new AggregateError([attempt('ECONNREFUSED', 'connect'), attempt('EHOSTUNREACH', 'connect')]), 'ECONNREFUSED'],
    ] as const) {
      const { fetchImpl } = recordingFetch(() => {
        throw new TypeError('fetch failed', { cause })
      })
      await assert.rejects(sabAddNzb(settings, nzbBytes, 'name', 'cat', fetchImpl), (error: unknown) => {
        assert.ok(isPlainSabError(error))
        assert.equal((error as Error).message, `Could not connect to SABnzbd, so the NZB was not sent (${code})`)
        return true
      })
    }
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    server.close()
    await once(server, 'close')
    const stopped = { ...settings, apiUrl: `http://127.0.0.1:${port}/api` }
    await assert.rejects(sabAddNzb(stopped, nzbBytes, 'name', 'cat'), /was not sent \(ECONNREFUSED\)$/)
  })

  test('a dropped connection, a timeout or a proxy that gave up is ambiguous and never sent again', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' })
    for (const outcome of [
      new TypeError('fetch failed', { cause: reset }),
      new DOMException('timed out', 'TimeoutError'),
      new Response('<html>nginx</html>', { status: 502 }),
      new Response('', { status: 408 }),
    ]) {
      const { fetchImpl, calls } = recordingFetch(() => {
        if (outcome instanceof Response) return outcome
        throw outcome
      })
      await assert.rejects(
        sabAddNzb(settings, nzbBytes, 'name', 'cat', fetchImpl),
        (error: unknown) => error instanceof SabnzbdAmbiguousError,
      )
      assert.equal(calls.length, 1)
    }
  })
})

test('SABnzbd reports free space in GiB and missing or unreadable figures stay unknown', async () => {
  const { fetchImpl } = recordingFetch((_url, index) =>
    queueResponse([], index === 0 ? { diskspace1: '161.16', diskspace2: '0.5' } : { diskspace1: 'n/a' }),
  )
  assert.deepEqual(await sabDiskSpace(settings, fetchImpl), {
    incomplete_free_bytes: Math.round(161.16 * 2 ** 30),
    complete_free_bytes: 2 ** 29,
  })
  assert.deepEqual(await sabDiskSpace(settings, fetchImpl), { incomplete_free_bytes: null, complete_free_bytes: null })
})

describe('sabQueueJobs', () => {
  test('converts binary megabytes, as SABnzbd reports them', async () => {
    const { fetchImpl } = recordingFetch(() =>
      queueResponse([
        {
          nzo_id: 'q1',
          filename: 'Show',
          status: 'Downloading',
          cat: 'sonarr-anime',
          mb: '10.5',
          mbleft: '5.25',
          percentage: '50.5',
          nzf_id: 'ignored',
        },
        {
          nzo_id: 'q2',
          filename: 'Other',
          status: 'Paused',
          cat: '',
          mb: '1',
          mbleft: '1',
          percentage: '0',
        },
      ]),
    )
    const read = await sabQueueJobs(settings, ['q1', 'q2'], fetchImpl)
    assert.equal(read.read_complete, true)
    assert.deepEqual(read.jobs, [
      {
        nzo_id: 'q1',
        name: 'Show',
        status: 'Downloading',
        category: 'sonarr-anime',
        total_bytes: 10.5 * 2 ** 20,
        downloaded_bytes: 5.25 * 2 ** 20,
        percentage: 50.5,
      },
      {
        nzo_id: 'q2',
        name: 'Other',
        status: 'Paused',
        category: '',
        total_bytes: 2 ** 20,
        downloaded_bytes: 0,
        percentage: 0,
      },
    ])
  })

  test('more than twenty ids are read in parallel batches of targeted requests', async () => {
    const { fetchImpl, calls } = heldFetch(3, url => {
      const first = url.searchParams.get('nzo_ids')?.split(',')[0]
      return queueResponse([{ nzo_id: first, filename: first, status: 'Queued', mb: '2', mbleft: '2' }])
    })
    const ids = Array.from({ length: 45 }, (_, index) => `id-${index}`)
    const read = await sabQueueJobs(settings, ids, fetchImpl)
    assert.equal(read.read_complete, true)
    assert.deepEqual(
      calls.map(({ url }) => url.searchParams.get('nzo_ids')?.split(',')),
      [ids.slice(0, 20), ids.slice(20, 40), ids.slice(40)],
    )
    assert.equal(calls[0].url.searchParams.get('output'), 'json')
    assert.equal(calls[0].url.searchParams.get('apikey'), settings.apiKey)
    assert.ok(calls.every(call => !call.url.searchParams.has('cat') && !call.url.searchParams.has('search')))
    assert.deepEqual(
      read.jobs.map(job => job.nzo_id),
      ['id-0', 'id-20', 'id-40'],
    )
  })

  test('an empty id list performs no request and reports a complete empty read', async () => {
    const { fetchImpl, calls } = recordingFetch(() => queueResponse([]))
    const read = await sabQueueJobs(settings, [], fetchImpl)
    assert.equal(calls.length, 0)
    assert.deepEqual(read.jobs, [])
    assert.equal(read.read_complete, true)
  })

  test('one failed chunk keeps successful jobs and marks the read incomplete', async () => {
    const { fetchImpl } = recordingFetch((_url, index) =>
      index === 0
        ? queueResponse([{ nzo_id: 'q1', filename: 'Show', status: 'Queued', mb: '2', mbleft: '2' }])
        : new Response('gateway exploded', { status: 502 }),
    )
    const ids = Array.from({ length: 25 }, (_, index) => `id-${index}`)
    const read = await sabQueueJobs(settings, ids, fetchImpl)
    assert.equal(read.read_complete, false)
    assert.deepEqual(
      read.jobs.map(job => job.nzo_id),
      ['q1'],
    )
  })

  test('missing, malformed, or unparseable queue slots cannot prove absence', async () => {
    for (const queue of [{}, { slots: null }, { slots: {} }, { slots: [null] }, { slots: [{}] }]) {
      const { fetchImpl } = recordingFetch(() => Response.json({ queue }))
      const read = await sabQueueJobs(settings, ['missing'], fetchImpl)
      assert.equal(read.read_complete, false, JSON.stringify(queue))
    }
  })
})

describe('sabHistoryJobs', () => {
  test('merges the archive read and converts numeric byte fields', async () => {
    const { fetchImpl, calls } = recordingFetch(url =>
      url.searchParams.get('archive') === '1'
        ? historyResponse([
            {
              nzo_id: 'h2',
              name: 'Archived',
              status: 'Completed',
              fail_message: '',
              category: 'cat',
              bytes: 2000,
              downloaded: 2000,
              loaded: false,
            },
          ])
        : historyResponse([
            {
              nzo_id: 'h1',
              name: 'Live',
              status: 'Failed',
              fail_message: 'not enough articles',
              category: 'cat',
              bytes: 1000,
              downloaded: 800,
              loaded: true,
            },
          ]),
    )
    const read = await sabHistoryJobs(settings, ['h1', 'h2'], fetchImpl)
    assert.equal(read.read_complete, true)
    assert.equal(calls.length, 2)
    assert.equal(calls.filter(call => call.url.searchParams.get('archive') === '1').length, 1)
    assert.deepEqual(read.jobs, [
      {
        nzo_id: 'h1',
        name: 'Live',
        status: 'Failed',
        fail_message: 'not enough articles',
        category: 'cat',
        total_bytes: 1000,
        downloaded_bytes: 800,
        loaded: true,
      },
      {
        nzo_id: 'h2',
        name: 'Archived',
        status: 'Completed',
        fail_message: '',
        category: 'cat',
        total_bytes: 2000,
        downloaded_bytes: 2000,
        loaded: false,
      },
    ])
  })

  test('active and archived history of every chunk are read at once, and an active entry wins over its archived copy', async () => {
    const slot = (nzo_id: string, status: string) => ({
      nzo_id,
      name: nzo_id,
      status,
      fail_message: '',
      category: 'cat',
      bytes: 1000,
      downloaded: 1000,
      loaded: false,
    })
    const ids = Array.from({ length: 25 }, (_, index) => `id-${index}`)
    const { fetchImpl, calls } = heldFetch(4, url =>
      url.searchParams.get('archive') === '1'
        ? historyResponse([slot('id-0', 'Failed'), slot('id-21', 'Completed')])
        : historyResponse(url.searchParams.get('nzo_ids')?.startsWith('id-0,') ? [slot('id-0', 'Extracting')] : []),
    )
    const read = await sabHistoryJobs(settings, ids, fetchImpl)
    assert.equal(calls.length, 4)
    assert.equal(read.read_complete, true)
    assert.deepEqual(
      read.jobs.map(job => [job.nzo_id, job.status]),
      [
        ['id-0', 'Extracting'],
        ['id-21', 'Completed'],
      ],
    )
  })

  test('a failing archive read marks the read incomplete so absence cannot be claimed', async () => {
    const { fetchImpl } = recordingFetch(url =>
      url.searchParams.get('archive') === '1' ? new Response('boom', { status: 500 }) : historyResponse([]),
    )
    const read = await sabHistoryJobs(settings, ['h1'], fetchImpl)
    assert.equal(read.read_complete, false)
    assert.deepEqual(read.jobs, [])
  })

  test('missing, malformed, or unparseable history slots cannot prove absence', async () => {
    for (const history of [{}, { slots: null }, { slots: {} }, { slots: [null] }, { slots: [{}] }]) {
      const { fetchImpl } = recordingFetch(() => Response.json({ history }))
      const read = await sabHistoryJobs(settings, ['missing'], fetchImpl)
      assert.equal(read.read_complete, false, JSON.stringify(history))
    }
  })
})

describe('controls', () => {
  test('pause succeeds only when a fresh targeted read confirms Paused', async () => {
    const { fetchImpl, calls } = recordingFetch(url =>
      url.searchParams.get('name') === 'pause'
        ? Response.json({ status: true, nzo_ids: [nzoId] })
        : queueResponse([{ nzo_id: nzoId, filename: 'Show', status: 'Paused', mb: '1', mbleft: '1' }]),
    )
    await sabPauseJob(settings, nzoId, fetchImpl)
    const control = calls[0]
    assert.equal(control.url.searchParams.get('mode'), 'queue')
    assert.equal(control.url.searchParams.get('name'), 'pause')
    assert.equal(control.url.searchParams.get('value'), nzoId)
    assert.equal(control.url.searchParams.get('output'), 'json')
  })

  test('pause throws when the confirmation read cannot establish the pause', async () => {
    const { fetchImpl } = recordingFetch(url =>
      url.searchParams.get('name') === 'pause'
        ? Response.json({ status: true })
        : queueResponse([{ nzo_id: nzoId, filename: 'Show', status: 'Downloading', mb: '1', mbleft: '1' }]),
    )
    await assert.rejects(sabPauseJob(settings, nzoId, fetchImpl), (error: unknown) => {
      assert.ok(isPlainSabError(error))
      assert.match((error as Error).message, /could not confirm/i)
      return true
    })
  })

  test('pause throws when SAB answers the control itself with an error body', async () => {
    const { fetchImpl, calls } = recordingFetch(() => Response.json({ error: 'Job not found' }))
    await assert.rejects(sabPauseJob(settings, nzoId, fetchImpl), (error: unknown) => {
      assert.ok(isPlainSabError(error))
      assert.match((error as Error).message, /Job not found/)
      return true
    })
    assert.equal(calls.length, 1)
  })

  test('resume throws when the job is still paused after the control', async () => {
    const { fetchImpl } = recordingFetch(url =>
      url.searchParams.get('name') === 'resume'
        ? Response.json({ status: true })
        : queueResponse([{ nzo_id: nzoId, filename: 'Show', status: 'Paused', mb: '1', mbleft: '1' }]),
    )
    await assert.rejects(sabResumeJob(settings, nzoId, fetchImpl), isPlainSabError)
  })

  async function deleteJob(queue: boolean, delFiles: boolean, fetchImpl: typeof fetch): Promise<void> {
    const [outcome] = await sabDeleteJobs(settings, [{ nzoId, queue, delFiles }], fetchImpl)
    if (!outcome.ok) throw outcome.error
  }

  // Answers like SABnzbd while a job leaves its queue for the history just before the delete arrives.
  function movingJob(status: string, queueDeleteAccepted: boolean, historyDeletes = true) {
    let inHistory = true
    return recordingFetch(url => {
      const mode = url.searchParams.get('mode')
      if (url.searchParams.get('name') === 'delete') {
        if (mode === 'queue')
          return Response.json({ status: queueDeleteAccepted, nzo_ids: queueDeleteAccepted ? [nzoId] : [] })
        if (historyDeletes) inHistory = false
        return Response.json({ status: true })
      }
      if (mode === 'queue') return queueResponse([])
      return historyResponse(
        inHistory && !url.searchParams.has('archive') ? [{ nzo_id: nzoId, name: 'Show', status }] : [],
      )
    })
  }
  const deletesOf = (calls: FetchCall[]) =>
    calls
      .filter(call => call.url.searchParams.get('name') === 'delete')
      .map(call => ['mode', 'value', 'archive', 'del_files'].map(name => call.url.searchParams.get(name)))

  test('a queue delete also deletes the job that moved into the history meanwhile', async () => {
    for (const accepted of [true, false]) {
      const { fetchImpl, calls } = movingJob('Queued', accepted)
      await deleteJob(true, true, fetchImpl)
      assert.deepEqual(deletesOf(calls), [
        ['queue', nzoId, null, '1'],
        ['history', nzoId, '0', '1'],
      ])
    }
  })

  test('a job SABnzbd goes on unpacking after a queue delete is not reported as removed', async () => {
    const { fetchImpl } = movingJob('Extracting', true, false)
    await assert.rejects(deleteJob(true, false, fetchImpl), /still in SABnzbd history.*Extracting/)
  })

  test('a job that completed during its queue delete is left alone and not reported as removed', async () => {
    const { fetchImpl, calls } = movingJob('Completed', true)
    await assert.rejects(deleteJob(true, true, fetchImpl), /finished this job before/)
    assert.deepEqual(deletesOf(calls), [['queue', nzoId, null, '1']])
  })

  test('a queue delete cannot claim the job is gone while the history cannot be read', async () => {
    const { fetchImpl } = recordingFetch(url => {
      if (url.searchParams.get('name') === 'delete') return Response.json({ status: true })
      return url.searchParams.get('mode') === 'queue' ? queueResponse([]) : new Response('lost', { status: 503 })
    })
    await assert.rejects(deleteJob(true, false, fetchImpl), /history state could not be read/)
  })

  test('a queue delete SABnzbd refused is an error when the job is in neither list', async () => {
    const { fetchImpl } = recordingFetch(url => {
      if (url.searchParams.get('name') === 'delete') return Response.json({ status: false, nzo_ids: [] })
      return url.searchParams.get('mode') === 'queue' ? queueResponse([]) : historyResponse([])
    })
    await assert.rejects(deleteJob(true, false, fetchImpl), /not successful/)
  })

  test('queue delete keeps files by default and throws while the job is still queued', async () => {
    const { fetchImpl, calls } = recordingFetch(url =>
      url.searchParams.get('name') === 'delete'
        ? Response.json({ status: true })
        : queueResponse([{ nzo_id: nzoId, filename: 'Show', status: 'Downloading', mb: '1', mbleft: '0.5' }]),
    )
    await assert.rejects(deleteJob(true, false, fetchImpl), (error: unknown) => {
      assert.ok(isPlainSabError(error))
      assert.match((error as Error).message, /still in the SABnzbd queue/)
      return true
    })
    assert.equal(calls[0].url.searchParams.get('del_files'), '0')
  })

  test('queue delete cannot claim absence when the confirmation read fails', async () => {
    const { fetchImpl } = recordingFetch(url =>
      url.searchParams.get('name') === 'delete'
        ? Response.json({ status: true })
        : new Response('lost', { status: 503 }),
    )
    await assert.rejects(deleteJob(true, false, fetchImpl), (error: unknown) => {
      assert.ok(isPlainSabError(error))
      assert.match((error as Error).message, /could not confirm/i)
      return true
    })
  })

  test('history delete confirms absence across both history and archive', async () => {
    const { fetchImpl, calls } = recordingFetch(url => {
      if (url.searchParams.get('name') === 'delete') return Response.json({ status: true })
      return historyResponse([])
    })
    await deleteJob(false, false, fetchImpl)
    const control = calls[0]
    assert.equal(control.url.searchParams.get('mode'), 'history')
    assert.equal(control.url.searchParams.get('name'), 'delete')
    assert.equal(control.url.searchParams.get('value'), nzoId)
    assert.equal(control.url.searchParams.get('archive'), '0')
    assert.equal(control.url.searchParams.get('del_files'), '0')
    assert.equal(calls.filter(call => call.url.searchParams.get('mode') === 'history').length, 3)
  })

  test('history delete throws while the record survives in the archive', async () => {
    const { fetchImpl } = recordingFetch(url => {
      if (url.searchParams.get('name') === 'delete') return Response.json({ status: true })
      if (url.searchParams.get('archive') === '1') {
        return historyResponse([
          { nzo_id: nzoId, name: 'Show', status: 'Completed', category: 'cat', bytes: 1, downloaded: 1 },
        ])
      }
      return historyResponse([])
    })
    await assert.rejects(deleteJob(false, true, fetchImpl), (error: unknown) => {
      assert.ok(isPlainSabError(error))
      assert.match((error as Error).message, /still in SABnzbd history or archive/)
      return true
    })
  })

  test('a transport failure during a control is a plain error, never ambiguous', async () => {
    const { fetchImpl } = recordingFetch(() => {
      throw new Error('ECONNREFUSED')
    })
    await assert.rejects(sabPauseJob(settings, nzoId, fetchImpl), (error: unknown) => {
      assert.ok(isPlainSabError(error))
      return true
    })
  })
})

describe('sabEndpointId', () => {
  test('strips credentials, a trailing /api and normalizes host case and default ports', () => {
    assert.equal(
      sabEndpointId('https://User:Sup3rSekret@Host.Example:8443/sabnzbd/api'),
      'https://host.example:8443/sabnzbd',
    )
    assert.equal(sabEndpointId('https://host.example:443/api'), 'https://host.example')
    assert.equal(sabEndpointId('http://host.example:80/'), 'http://host.example')
    assert.ok(!sabEndpointId('https://user:pass@host/api').includes('pass'))
    assert.ok(!sabEndpointId('https://user:pass@host/api').includes('user'))
  })

  test('endpoints differing only by trailing slash or /api suffix compare equal', () => {
    const ids = new Set([
      sabEndpointId('https://sab.lan/api'),
      sabEndpointId('https://sab.lan/api/'),
      sabEndpointId('https://sab.lan'),
      sabEndpointId('https://sab.lan/'),
    ])
    assert.deepEqual([...ids], ['https://sab.lan'])
    const proxied = new Set([
      sabEndpointId('https://reverse.proxy:9443/sabnzbd/api'),
      sabEndpointId('https://reverse.proxy:9443/sabnzbd/api/'),
    ])
    assert.deepEqual([...proxied], ['https://reverse.proxy:9443/sabnzbd'])
  })
})

test('job names are sent without a .nzb suffix and fall back to the source hash', () => {
  assert.equal(sabSubmissionName('Show S01 [Group].nzb', 'f'.repeat(40)), 'Show S01 [Group]')
  assert.equal(sabSubmissionName('Show S01.mkv', 'f'.repeat(40)), 'Show S01.mkv')
  assert.equal(sabSubmissionName('Show v2 / Its Other Title (S01)', 'f'.repeat(40)), 'Show v2 - Its Other Title (S01)')
  assert.equal(sabSubmissionName(undefined, 'abcdef0123456789'.repeat(3)), 'abcdef012345')
})

test('a job is found under the name SABnzbd lists it by, and under no other', async () => {
  const submitted = '[Group] "NieR:Automata" - Why? (WEB)'
  const find = async (listed: string) => {
    const jobs = await sabFindJobsByName(settings, submitted, async (input: RequestInfo | URL) => {
      const { searchParams } = new URL(String(input))
      const section = searchParams.get('mode')!
      const slots =
        section === 'queue' && listed.toLowerCase().includes(searchParams.get('search')!)
          ? [{ nzo_id: 'nzo-1', filename: listed, cat: 'anime' }]
          : []
      return Response.json({ [section]: { slots } })
    })
    return jobs.length === 1
  }
  for (const [listed, found] of [
    [submitted, true],
    ["[Group] 'NieR-Automata' - Why? (WEB)", true],
    ["[Group] 'NieR-Automata' - Why! (WEB)", true],
    ['[Group] _NieR_Automata_ - Why? (WEB)', true],
    ['[Group] _NieR_Automata_ - Why_ (WEB)', true],
    ['[Group] _NieR Automata_ - Why? (WEB)', false],
    ['[Group] _NieR_Automata_ _ Why? (WEB)', false],
    ['[Group] _NieR_Automata_ - Why? (WEB) 2', false],
  ] as const)
    assert.equal(await find(listed), found, listed)
})

test('category checks report only configured categories SABnzbd lacks and never guess when the list is unreadable', async () => {
  const cats = (async () => Response.json({ categories: ['*', 'TV', 'sonarr-anime'] })) as unknown as typeof fetch
  assert.deepEqual(await sabMissingCategories(settings, ['sonarr-anime', 'tv', 'radarr-anime', ''], cats), [
    'radarr-anime',
  ])
  const broken = (async () => Response.json({ error: 'API Key Incorrect' })) as unknown as typeof fetch
  assert.equal(await sabMissingCategories(settings, ['sonarr-anime'], broken), null)
})
