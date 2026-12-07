import assert from 'node:assert/strict'
import { test } from 'node:test'
import { jobResult } from '../shared/download-contracts.js'
import { observeActiveDownloadJob, waitForDownloadJob, watchDownloadJob } from '../frontend/src/bulk-job-store.js'
import { refreshedCancelList, seedCancelList } from '../frontend/src/bulk-cancel-list.js'
import {
  controlDownload,
  currentDownloadAssociations,
  getDownloadSnapshot,
  getDownloadsBySeason,
  hasCancelableDownload,
  observeActiveDownloads,
  refreshDownloads,
  reloadDownloads,
  subscribeDownloads,
} from '../frontend/src/download-store.js'
import {
  invalidateDownloadProgress,
  type DownloadJobStatus,
  type DownloadProgress,
  type SelectionInput,
  type UsenetAvailabilityResult,
} from '../frontend/src/api.js'
import type { ResultItem, Status } from '../frontend/src/types.js'
import {
  getStatusUpdatedAt,
  keepUnchangedStatus,
  publishStatusUpdatedAt,
  statusPoll,
  subscribeStatusUpdatedAt,
} from '../frontend/src/status-poll.js'
import { logPoll } from '../frontend/src/log-poll.js'
import { setImmediate as settle } from 'node:timers/promises'
import { visiblePoll } from '../frontend/src/visible-poll.js'
import {
  availabilityKey,
  observeUsenetAvailability,
  type AvailabilitySnapshot,
} from '../frontend/src/usenet-observation.js'

const unit = {
  unit_id: 'torrent:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:anime',
  protocol: 'torrent' as const,
  source_hash: 'a'.repeat(40),
  label: 'Show',
  selections: [{ key: 'show-1', release: 0 }],
}

test('one job observer retries connectivity failures and follows the accepted ID', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const timers: (() => void)[] = []
  globalThis.window = {
    setTimeout: (callback: () => void) => {
      timers.push(callback)
      return timers.length
    },
    clearTimeout: () => {},
  } as unknown as Window & typeof globalThis
  const accepted: DownloadJobStatus = {
    id: 'accepted-job',
    existing: [],
    targets: [{ key: 'show-1', release: 0 }],
    ok: true,
    finished: false,
    pending: [unit],
    added: [],
    failures: [],
  }
  const finished = { ...accepted, finished: true, pending: [], added: [unit] }
  const paths: string[] = []
  let attempts = 0
  globalThis.fetch = async input => {
    paths.push(String(input))
    if (++attempts === 1) throw new Error('Temporary connection failure')
    return Response.json(finished)
  }
  try {
    const updates: boolean[] = []
    const result = waitForDownloadJob(accepted, job => updates.push(job.finished))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(updates, [false], 'A lost status request must not mark the job failed')
    assert.equal(timers.length, 1)
    timers.shift()!()
    assert.deepEqual((await result).added, accepted.pending)
    assert.deepEqual(paths, ['/api/download-jobs/accepted-job', '/api/download-jobs/accepted-job'])
    assert.deepEqual(updates, [false, true])
  } finally {
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('record-keyed snapshot follows control commands even without subscribers', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = { setTimeout: () => 1, clearTimeout: () => {}, dispatchEvent: () => true } as unknown as Window &
    typeof globalThis
  const recordId = 't:' + 'a'.repeat(40)
  const row: DownloadProgress = {
    record_id: recordId,
    protocol: 'torrent',
    client: 'qbittorrent',
    source_hash: 'a'.repeat(40),
    native_id: 'a'.repeat(40),
    phase: 'downloading',
    state: 'downloading',
    category: 'anime',
    labels: [],
    title: 'Show',
    season: 1,
    part: '',
    release_group: 'Group',
    tracker: 'Nyaa',
    size: 100,
    associations: [{ key: 'show-1', release: 0 }],
    progress: 0.5,
    downloaded: 50,
    total_size: 100,
    speed: 10,
    capabilities: { pause: true, resume: true, remove: true, remove_files: true },
    updated_at: new Date().toISOString(),
  }
  let acceptControl!: (value: Response) => void
  let removed = false
  globalThis.fetch = async input => {
    if (String(input) === '/api/download_control')
      return new Promise<Response>(resolve => {
        acceptControl = resolve
      })
    return Response.json({ ok: true, downloads: removed ? {} : { [recordId]: row } })
  }
  try {
    invalidateDownloadProgress()
    const unsubscribe = subscribeDownloads(() => {})
    const command = controlDownload(recordId, 'remove', false)
    unsubscribe()
    removed = true
    acceptControl(Response.json({ ok: true, download: null }))
    await command
    assert.equal(getDownloadSnapshot()[recordId], undefined, 'A removed record leaves the snapshot')
    const again = subscribeDownloads(() => {})
    await new Promise(resolve => setImmediate(resolve))
    removed = false
    await refreshDownloads()
    assert.equal(getDownloadSnapshot()[recordId]?.phase, 'downloading')
    again()
  } finally {
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    invalidateDownloadProgress()
  }
})

test('a progress update changes only its own download; the others keep their objects and the season index', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = { setTimeout: () => 1, clearTimeout: () => {}, dispatchEvent: () => true } as unknown as Window &
    typeof globalThis
  const row = (record_id: string, key: string, changes: Partial<DownloadProgress> = {}): DownloadProgress => ({
    record_id,
    protocol: 'torrent',
    client: 'qbittorrent',
    source_hash: 'a'.repeat(40),
    native_id: record_id,
    phase: 'downloading',
    state: 'downloading',
    category: 'anime',
    labels: [],
    title: 'Show',
    season: 1,
    part: '',
    release_group: 'Group',
    tracker: 'Nyaa',
    size: 100,
    associations: [{ key, release: 0 }],
    progress: 0.5,
    downloaded: 50,
    total_size: 100,
    speed: 10,
    capabilities: { pause: true, resume: true, remove: true, remove_files: true },
    updated_at: '2026-12-01T00:00:00.000Z',
    ...changes,
  })
  let answer: DownloadProgress[] = []
  globalThis.fetch = async () =>
    Response.json({ ok: true, downloads: Object.fromEntries(answer.map(item => [item.record_id, item])) })
  const cancelable: boolean[] = []
  const unsubscribe = subscribeDownloads(() => void cancelable.push(hasCancelableDownload()))
  try {
    answer = [row('active', 'show-1'), row('done', 'other-1', { phase: 'complete', progress: 1, downloaded: 100 })]
    await reloadDownloads()
    const done = getDownloadSnapshot().done
    const otherSeason = getDownloadsBySeason().get('other-1')
    assert.deepEqual(otherSeason, [done], 'Each download is indexed under the season it is associated with')
    assert.equal(hasCancelableDownload(), true)

    answer = [row('active', 'show-1', { progress: 0.75, downloaded: 75 }), answer[1]]
    await reloadDownloads()
    assert.equal(getDownloadSnapshot().done, done, 'An unchanged download keeps its object')
    assert.equal(getDownloadsBySeason().get('other-1')?.[0], done)
    assert.equal(getDownloadsBySeason().get('show-1')?.[0].downloaded, 75, 'The changed download is re-indexed')
    assert.deepEqual(cancelable, [true, true], 'Whether anything can be cancelled holds across progress updates')

    answer = [row('active', 'show-1', { phase: 'complete', progress: 1, downloaded: 100 }), answer[1]]
    await reloadDownloads()
    assert.equal(hasCancelableDownload(), false, 'Nothing is cancelable once every download finished')
  } finally {
    unsubscribe()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    invalidateDownloadProgress()
  }
})

/** A download in the store's snapshot as the server reports it, for the control tests. */
const controlled = (record_id: string, changes: Partial<DownloadProgress> = {}): DownloadProgress => ({
  record_id,
  protocol: 'usenet',
  client: 'sabnzbd',
  source_hash: 'c'.repeat(40),
  native_id: 'nzo-1',
  phase: 'downloading',
  state: 'Downloading',
  category: 'anime',
  labels: [],
  title: 'Show',
  season: 1,
  part: '',
  release_group: 'Group',
  tracker: 'Nyaa',
  size: 100,
  associations: [{ key: 'show-1', release: 0 }],
  progress: 0.5,
  downloaded: 50,
  total_size: 100,
  speed: 10,
  capabilities: { pause: true, resume: false, remove: true, remove_files: true },
  updated_at: '2026-12-01T00:00:00.000Z',
  ...changes,
})

/**
 * Runs `body` with a store holding `rows`, whose control requests wait for the answer `body` gives them through
 * `answer`, oldest request first; `controls` counts the control requests and `reads` the progress reads after the
 * first. Progress reads answer with `rows` as they are at the time.
 */
async function withControlledStore(
  rows: DownloadProgress[],
  body: (port: {
    answer: (response: Response) => void
    controls: () => number
    reads: () => number
    notified: () => number
  }) => Promise<void>,
) {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = { setTimeout: () => 1, clearTimeout: () => {}, dispatchEvent: () => true } as unknown as Window &
    typeof globalThis
  const waiting: ((value: Response) => void)[] = []
  let controls = 0
  let reads = 0
  globalThis.fetch = async input => {
    if (String(input) === '/api/download_control') {
      controls++
      return new Promise<Response>(resolve => {
        waiting.push(resolve)
      })
    }
    reads++
    return Response.json({ ok: true, downloads: Object.fromEntries(rows.map(row => [row.record_id, row])) })
  }
  let notified = 0
  const unsubscribe = subscribeDownloads(() => notified++)
  try {
    await reloadDownloads()
    const readsBefore = reads
    await body({
      answer: response => waiting.shift()?.(response),
      controls: () => controls,
      reads: () => reads - readsBefore,
      notified: () => notified,
    })
  } finally {
    unsubscribe()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    invalidateDownloadProgress()
  }
}

test('Pause shows at once and the store adopts the download the server answers with', async () => {
  const live = controlled('usenet:live')
  await withControlledStore([live], async port => {
    const before = port.notified()
    const command = controlDownload(live.record_id, 'pause')
    const shown = getDownloadSnapshot()[live.record_id]
    assert.equal(port.notified(), before + 1, 'The card is told before the server answers')
    assert.equal(shown.phase, 'paused')
    assert.equal(shown.speed, 0)
    assert.deepEqual(shown.capabilities, { pause: false, resume: true, remove: true, remove_files: true })
    assert.equal(getDownloadsBySeason().get('show-1')?.[0], shown, 'The season index shows the paused download')
    await settle()
    assert.equal(port.controls(), 1)
    const confirmed = controlled(live.record_id, { phase: 'paused', state: 'Paused', speed: 0, downloaded: 51 })
    port.answer(Response.json({ ok: true, download: confirmed }))
    await command
    assert.deepEqual(getDownloadSnapshot()[live.record_id], confirmed, 'The answered download replaces the guess')
    assert.equal(port.reads(), 0, 'The answer is enough: no progress read follows the control')
  })
})

test('Resume shows at once and a refused Resume restores the download and reports why', async () => {
  const paused = controlled('usenet:paused', {
    phase: 'paused',
    state: 'Paused',
    speed: 0,
    capabilities: { pause: false, resume: true, remove: true, remove_files: true },
  })
  await withControlledStore([paused], async port => {
    const original = getDownloadSnapshot()[paused.record_id]
    const command = controlDownload(paused.record_id, 'resume')
    assert.equal(getDownloadSnapshot()[paused.record_id].phase, 'downloading')
    assert.deepEqual(getDownloadSnapshot()[paused.record_id].capabilities, {
      pause: true,
      resume: false,
      remove: true,
      remove_files: true,
    })
    await settle()
    port.answer(Response.json({ ok: false, error: 'This job is not in the SABnzbd queue anymore.' }, { status: 409 }))
    await assert.rejects(command, /not in the SABnzbd queue/)
    assert.equal(getDownloadSnapshot()[paused.record_id], original, 'The download returns as it was')
    assert.equal(getDownloadsBySeason().get('show-1')?.[0], original)
  })
})

test('Remove hides the download at once and brings it back when the removal fails', async () => {
  const live = controlled('usenet:live')
  await withControlledStore([live], async port => {
    const original = getDownloadSnapshot()[live.record_id]
    const command = controlDownload(live.record_id, 'remove', true)
    assert.equal(getDownloadSnapshot()[live.record_id], undefined)
    assert.equal(getDownloadsBySeason().get('show-1'), undefined)
    assert.equal(hasCancelableDownload(), false)
    await settle()
    port.answer(Response.json({ ok: false, error: 'SABnzbd queue delete failed' }, { status: 502 }))
    await assert.rejects(command, /queue delete failed/)
    assert.equal(getDownloadSnapshot()[live.record_id], original)
    assert.equal(hasCancelableDownload(), true)

    const again = controlDownload(live.record_id, 'remove', true)
    await settle()
    port.answer(Response.json({ ok: true, download: null }))
    await again
    assert.equal(getDownloadSnapshot()[live.record_id], undefined, 'A confirmed removal stays removed')
  })
})

test('progress reads answered while a control is pending do not undo what the card shows', async () => {
  const live = controlled('usenet:live')
  const other = controlled('usenet:other', { native_id: 'nzo-2', associations: [{ key: 'show-2', release: 0 }] })
  await withControlledStore([live, other], async port => {
    const command = controlDownload(live.record_id, 'pause')
    // A poll that read the client before the pause reached it answers with the download still running.
    await refreshDownloads()
    assert.equal(port.reads(), 1)
    assert.equal(getDownloadSnapshot()[live.record_id].phase, 'paused', 'The pending pause still shows')
    assert.equal(getDownloadSnapshot()[other.record_id].phase, 'downloading')
    port.answer(Response.json({ ok: true, download: controlled(live.record_id, { phase: 'paused', speed: 0 }) }))
    await command
    assert.equal(getDownloadSnapshot()[live.record_id].phase, 'paused')
    await reloadDownloads()
    assert.equal(getDownloadSnapshot()[live.record_id].phase, 'downloading', 'Once answered, reads apply again')
  })
})

test('a second control on the same download keeps showing until it is answered, whatever the first one answers', async () => {
  const live = controlled('usenet:live')
  const rows = [live]
  await withControlledStore(rows, async port => {
    const pause = controlDownload(live.record_id, 'pause')
    const resume = controlDownload(live.record_id, 'resume')
    assert.equal(getDownloadSnapshot()[live.record_id].phase, 'downloading', 'The newest control shows')
    await settle()
    assert.equal(port.controls(), 2)
    const paused = controlled(live.record_id, { phase: 'paused', state: 'Paused', speed: 0, downloaded: 51 })
    port.answer(Response.json({ ok: true, download: paused }))
    await pause
    assert.equal(getDownloadSnapshot()[live.record_id].phase, 'downloading', 'The pending Resume still shows')
    rows[0] = paused
    await refreshDownloads()
    assert.equal(
      getDownloadSnapshot()[live.record_id].phase,
      'downloading',
      'A read that saw the client paused does not undo the pending Resume',
    )
    const resumed = controlled(live.record_id, { downloaded: 60 })
    port.answer(Response.json({ ok: true, download: resumed }))
    await resume
    assert.deepEqual(getDownloadSnapshot()[live.record_id], resumed, 'The newest answer is adopted')
  })
})

test('a refused second control returns the download to what the first control answered', async () => {
  const live = controlled('usenet:live')
  await withControlledStore([live], async port => {
    const pause = controlDownload(live.record_id, 'pause')
    const resume = controlDownload(live.record_id, 'resume')
    await settle()
    const paused = controlled(live.record_id, { phase: 'paused', state: 'Paused', speed: 0, downloaded: 51 })
    port.answer(Response.json({ ok: true, download: paused }))
    await pause
    port.answer(Response.json({ ok: false, error: 'This job is not in the SABnzbd queue anymore.' }, { status: 409 }))
    await assert.rejects(resume, /not in the SABnzbd queue/)
    assert.deepEqual(getDownloadSnapshot()[live.record_id], paused, 'The download shows as the Pause left it')
  })
})

test('a refused first control leaves the newer pending control showing', async () => {
  const live = controlled('usenet:live')
  await withControlledStore([live], async port => {
    const pause = controlDownload(live.record_id, 'pause')
    const remove = controlDownload(live.record_id, 'remove', false)
    await settle()
    port.answer(Response.json({ ok: false, error: 'SABnzbd pause failed' }, { status: 502 }))
    await assert.rejects(pause, /pause failed/)
    assert.equal(getDownloadSnapshot()[live.record_id], undefined, 'The pending Remove still hides the download')
    port.answer(Response.json({ ok: true, download: null }))
    await remove
    assert.equal(getDownloadSnapshot()[live.record_id], undefined)
  })
})

test('jobResult reports in-flight units as pending rows and settles them once added', () => {
  const unitB = {
    unit_id: 'usenet:bbbbbbbbbbbb:anime',
    protocol: 'usenet' as const,
    source_hash: 'b'.repeat(40),
    label: 'Show 2',
    selections: [{ key: 'show-2', release: 1 }],
  }
  const inflight = {
    ok: true,
    finished: false,
    targets: [
      { key: 'show-1', release: 0 },
      { key: 'show-2', release: 1 },
    ],
    pending: [unit, unitB],
    existing: [],
    added: [],
    failures: [],
  }
  const running = jobResult(inflight)
  const row = running.rows.find(item => item.key === 'show-1' && item.release === 0)
  assert.ok(row, 'A still-pending unit keeps a visible row')
  assert.equal(row.status, 'pending')
  assert.deepEqual(row.protocols, ['torrent'])
  assert.equal(running.rows.find(item => item.key === 'show-2')?.status, 'pending')
  assert.equal(running.count, 0)
  const settled = jobResult({ ...inflight, finished: true, pending: [], added: [unit], existing: [unitB] })
  assert.equal(settled.rows.find(item => item.key === 'show-1')?.status, 'added')
  assert.equal(settled.rows.find(item => item.key === 'show-2')?.status, 'existing')
  assert.equal(settled.count, 2)
})

test('shared records attach to all covered current releases without duplicate associations', () => {
  const hash = 'a'.repeat(40)
  const release = {
    kind: 'best',
    releaseGroup: 'Current',
    tracker: 'Nyaa',
    info_hashes: [hash],
    selected_files: ['01.mkv'],
    torrent_available: true,
    size: 100,
  }
  const seasons = [
    { key: 'one', releases: [release] },
    { key: 'two', releases: [{ ...release, selected_files: ['02.mkv'] }] },
  ] as ResultItem[]
  const associations = [
    { key: 'one', release: 0 },
    { key: 'two', release: 0 },
    { key: 'one', release: 0 },
  ]
  const progress = {
    record_id: 'original-record',
    protocol: 'torrent',
    source_hash: hash,
    category: 'anime',
    associations,
    scope: ['01.mkv', '02.mkv'],
  } as DownloadProgress
  assert.deepEqual(currentDownloadAssociations(progress, seasons), associations.slice(0, 2))
  assert.deepEqual(
    currentDownloadAssociations({ ...progress, scope: ['01.mkv'] }, seasons),
    associations.slice(0, 1),
    'A partial acquisition cannot cover a different cour',
  )
  assert.deepEqual(
    currentDownloadAssociations({ ...progress, scope: undefined }, seasons),
    associations.slice(0, 2),
    'A whole source covers each saved current association',
  )
  assert.deepEqual(
    currentDownloadAssociations(progress, [
      { key: 'one', releases: [{ ...release, selected_files: undefined }] },
    ] as ResultItem[]),
    [],
    'A scoped acquisition cannot block a new whole-source recommendation',
  )
  const replaced = [{ key: 'one', releases: [{ ...release, info_hashes: ['b'.repeat(40)] }] }] as ResultItem[]
  assert.deepEqual(
    currentDownloadAssociations(progress, replaced),
    [],
    'An obsolete hash stays an original record rather than blocking its replacement',
  )
  assert.equal(progress.record_id, 'original-record')
  assert.deepEqual(
    progress.associations,
    associations,
    'Resolving the current recommendation does not rewrite the original acquisition',
  )
  assert.deepEqual(
    currentDownloadAssociations({ ...progress, protocol: 'usenet', scope: undefined }, seasons),
    associations.slice(0, 2),
  )
})

const availabilitySelection = (key: string): SelectionInput => ({ key, release: 0, identity: `identity:${key}` })
const availabilityRow = (key: string, changes: Partial<UsenetAvailabilityResult> = {}): UsenetAvailabilityResult => ({
  ...availabilitySelection(key),
  identity: `identity:${key}`,
  hashes: [
    {
      hash: 'a'.repeat(40),
      state: changes.aggregate || 'available',
      checked_at: changes.checked_at ?? '2026-11-18T10:00:00.000Z',
      stale: changes.stale ?? true,
      refreshing: changes.refreshing ?? true,
    },
  ],
  aggregate: 'available',
  checked_at: '2026-11-18T10:00:00.000Z',
  stale: true,
  refreshing: true,
  ...changes,
})
const availabilityReply = (rows: UsenetAvailabilityResult[], generation = 1) =>
  Response.json({
    ok: true,
    config_generation: generation,
    sabnzbd_configured: true,
    providers_enabled: { animetosho: true, amenzb: false },
    results: rows,
  })

async function availabilityFixture(
  run: (
    timers: Map<number, () => void>,
    snapshots: AvailabilitySnapshot[],
    controller: AbortController,
  ) => Promise<void>,
) {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  globalThis.window = {
    setTimeout: (callback: () => void) => {
      timers.set(++nextTimer, callback)
      return nextTimer
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  } as unknown as Window & typeof globalThis
  const controller = new AbortController()
  try {
    await run(timers, [], controller)
  } finally {
    controller.abort()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
}

const pollAvailability = async (timers: Map<number, () => void>) => {
  const [id, callback] = [...timers.entries()][0] || []
  assert.ok(callback, 'A refreshing snapshot schedules an observation')
  timers.delete(id)
  callback()
  await settle()
}

test('cached availability appears before a held refresh and manual refresh retains its timestamp', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    const held = Promise.withResolvers<Response>()
    const requests: { selections: SelectionInput[]; refresh?: boolean }[] = []
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return requests.length === 1 ? availabilityReply([availabilityRow('cached')]) : held.promise
    }
    const observing = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    const cached = snapshots.at(-1)!
    assert.equal(cached.rows[availabilityKey(availabilitySelection('cached'))].aggregate, 'available')
    assert.equal(cached.rows[availabilityKey(availabilitySelection('cached'))].checked_at, '2026-11-18T10:00:00.000Z')
    await pollAvailability(timers)
    assert.equal(requests.length, 2)
    assert.equal(snapshots.at(-1), cached, 'A held background read does not erase visible availability')
    controller.abort()
    held.resolve(availabilityReply([availabilityRow('cached', { aggregate: 'no_match', refreshing: false })]))
    await observing
    const manualController = new AbortController()
    const manualHeld = Promise.withResolvers<Response>()
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return manualHeld.promise
    }
    const manual = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: manualController.signal,
      refresh: true,
      initial: cached,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))].aggregate, 'available')
    assert.equal(
      snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))].checked_at,
      cached.rows[availabilityKey(availabilitySelection('cached'))].checked_at,
    )
    assert.equal(requests.at(-1)!.refresh, true)
    manualHeld.resolve(
      availabilityReply([
        availabilityRow('cached', { stale: false, refreshing: false, checked_at: '2026-11-22T10:00:00.000Z' }),
      ]),
    )
    await manual
    assert.equal(
      snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))].checked_at,
      '2026-11-22T10:00:00.000Z',
    )
    assert.equal(timers.size, 0)
  })
})

test('mixed snapshots poll only refreshing identities without forcing work and stop after a refresh failure', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    const requests: { selections: SelectionInput[]; refresh?: boolean }[] = []
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1)
        return availabilityReply([
          availabilityRow('known', { refreshing: false }),
          availabilityRow('missing', { aggregate: 'not_checked', checked_at: '', stale: false }),
        ])
      return availabilityReply([
        availabilityRow('missing', {
          aggregate: 'not_checked',
          checked_at: '',
          stale: false,
          refreshing: false,
          refresh_error: 'Fixture provider timed out',
        }),
      ])
    }
    const observing = observeUsenetAvailability([availabilitySelection('known'), availabilitySelection('missing')], {
      signal: controller.signal,
      refresh: true,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('missing'))].aggregate, 'not_checked')
    await pollAvailability(timers)
    await observing
    assert.deepEqual(requests, [
      { selections: [availabilitySelection('known'), availabilitySelection('missing')], refresh: true },
      { selections: [availabilitySelection('missing')] },
    ])
    assert.equal(snapshots.at(-1)!.error, 'Fixture provider timed out')
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('known'))].aggregate, 'available')
    assert.equal(timers.size, 0, 'Failed work does not poll forever')
  })
})

test('connectivity failures keep last-known availability and cancel the refreshing indicator', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    let calls = 0
    globalThis.fetch = async () => {
      if (++calls === 1) return availabilityReply([availabilityRow('cached')])
      throw new Error('Fixture connection lost')
    }
    const observing = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    await pollAvailability(timers)
    await observing
    const row = snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))]
    assert.equal(row.aggregate, 'available')
    assert.equal(row.checked_at, '2026-11-18T10:00:00.000Z')
    assert.equal(row.refreshing, false)
    assert.equal(row.refresh_error, 'Fixture connection lost')
    assert.equal(timers.size, 0)
  })
})

test('closing an observation clears polling and a replacement ignores the canceled response', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    const held = Promise.withResolvers<Response>()
    globalThis.fetch = async () => held.promise
    const old = observeUsenetAvailability([availabilitySelection('old')], {
      signal: controller.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    controller.abort()
    const replacement = new AbortController()
    globalThis.fetch = async () =>
      availabilityReply([
        availabilityRow('replacement', { refreshing: false }),
        availabilityRow('old', { refreshing: false }),
      ])
    await observeUsenetAvailability([availabilitySelection('replacement')], {
      signal: replacement.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    const latest = snapshots.at(-1)
    held.resolve(availabilityReply([availabilityRow('old')]))
    await old
    assert.equal(snapshots.at(-1), latest)
    assert.deepEqual(
      Object.keys(latest!.rows),
      [availabilityKey(availabilitySelection('replacement'))],
      'Only requested canonical identities may attach',
    )
    const closing = new AbortController()
    globalThis.fetch = async () => availabilityReply([availabilityRow('cached')])
    const polling = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: closing.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    assert.equal(timers.size, 1)
    closing.abort()
    await polling
    assert.equal(timers.size, 0)
  })
})

test('a changed config generation discards old rows and re-observes the whole requested scope', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    const requests: { selections: SelectionInput[] }[] = []
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1)
        return availabilityReply([availabilityRow('cached', { refreshing: false }), availabilityRow('pending')], 4)
      if (requests.length === 2)
        return availabilityReply([availabilityRow('pending', { aggregate: 'no_match', refreshing: false })], 5)
      return availabilityReply(
        [
          availabilityRow('cached', { aggregate: 'not_checked', checked_at: '', refreshing: false }),
          availabilityRow('pending', { aggregate: 'no_match', refreshing: false }),
        ],
        5,
      )
    }
    const selections = [availabilitySelection('cached'), availabilitySelection('pending')]
    const observing = observeUsenetAvailability(selections, {
      signal: controller.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    await pollAvailability(timers)
    await observing
    const changed = snapshots.find(snapshot => snapshot.configGeneration === 5)!
    assert.equal(
      changed.rows[availabilityKey(availabilitySelection('cached'))],
      undefined,
      'The old provider scope is cleared before any new result appears',
    )
    assert.deepEqual(
      requests.map(request => request.selections),
      [selections, [availabilitySelection('pending')], selections],
    )
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))].aggregate, 'not_checked')
    assert.equal(timers.size, 0)
  })
})

test('search, verify and cancel go out with the first request only and are confirmed before its snapshot', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    const requests: Record<string, unknown>[] = []
    const usage = [{ indexer: 'Geek', fetches_left: 19 }]
    const unverified = (key: string, refreshing: boolean) =>
      availabilityRow(key, {
        aggregate: 'unverified',
        search: 'prowlarr',
        refreshing,
        hashes: [{ hash: 'files:' + 'a'.repeat(40), state: 'unverified', provider: 'prowlarr', candidate_count: 2 }],
      })
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1)
        return Response.json({
          ok: true,
          config_generation: 1,
          sabnzbd_configured: true,
          providers_enabled: { animetosho: true, amenzb: false },
          prowlarr_usage: usage,
          results: [unverified('checked', true), unverified('dropped', false), unverified('searched', true)],
        })
      return availabilityReply([
        availabilityRow('checked', { search: 'prowlarr', refreshing: false }),
        availabilityRow('searched', { aggregate: 'no_match', search: 'prowlarr', refreshing: false }),
      ])
    }
    const selections = ['checked', 'dropped', 'searched'].map(availabilitySelection)
    const order: string[] = []
    const observing = observeUsenetAvailability(selections, {
      signal: controller.signal,
      search: [{ key: 'searched', release: 0 }],
      verify: [selections[0], { key: 'elsewhere', release: 0 }],
      cancelVerify: [selections[1]],
      onRequested: sent => {
        order.push('requested')
        assert.deepEqual(sent, { verify: [selections[0]], cancel: [selections[1]] })
      },
      onSnapshot: snapshot => {
        if (Object.keys(snapshot.rows).length) order.push('snapshot')
        snapshots.push(snapshot)
      },
    })
    await settle()
    assert.deepEqual(order, ['requested', 'snapshot'], 'The ledger knows about a check before its row is shown')
    assert.deepEqual(snapshots.at(-1)!.usage, usage)
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(selections[0])].aggregate, 'unverified')
    await pollAvailability(timers)
    await observing
    assert.deepEqual(requests, [
      {
        selections,
        search: [{ key: 'searched', release: 0 }],
        verify: [{ key: 'checked', release: 0 }],
        cancel_verify: [{ key: 'dropped', release: 0 }],
      },
      { selections: [selections[0], selections[2]] },
    ])
    assert.deepEqual(order, ['requested', 'snapshot', 'snapshot'], 'Polling asks for no work')
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(selections[0])].aggregate, 'available')
    assert.deepEqual(snapshots.at(-1)!.usage, usage, 'The last reported usage stays while a poll does not repeat it')
    assert.equal(timers.size, 0)
  })
})

test('a changed config generation discards unverified rows and what the indexers allowed', async () => {
  await availabilityFixture(async (_timers, snapshots, controller) => {
    const selections = [availabilitySelection('unverified')]
    const row = availabilityRow('unverified', {
      aggregate: 'unverified',
      search: 'prowlarr',
      refreshing: false,
      hashes: [{ hash: 'files:' + 'a'.repeat(40), state: 'unverified', provider: 'prowlarr', candidate_count: 3 }],
    })
    const initial: AvailabilitySnapshot = {
      rows: { [availabilityKey(selections[0])]: row },
      configGeneration: 4,
      sabnzbdConfigured: true,
      loading: false,
      error: null,
      usage: [{ indexer: 'Geek', fetches_left: 3 }],
    }
    globalThis.fetch = async () =>
      availabilityReply(
        [
          availabilityRow('unverified', {
            aggregate: 'not_checked',
            search: 'prowlarr',
            checked_at: '',
            refreshing: false,
          }),
        ],
        5,
      )
    await observeUsenetAvailability(selections, {
      signal: controller.signal,
      initial,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    assert.equal(snapshots[0].rows[availabilityKey(selections[0])].aggregate, 'unverified')
    assert.deepEqual(snapshots[0].usage, initial.usage, 'Known rows stay visible until the server answers')
    const latest = snapshots.at(-1)!
    assert.equal(latest.configGeneration, 5)
    assert.equal(latest.rows[availabilityKey(selections[0])].aggregate, 'not_checked')
    assert.equal(latest.usage, undefined, 'Usage of the earlier provider configuration is not carried over')
  })
})

test('large reviews publish each cached batch before later batches finish', async () => {
  await availabilityFixture(async (_timers, snapshots, controller) => {
    const held = Promise.withResolvers<Response>()
    let calls = 0
    let generation = 1
    globalThis.fetch = async (_input, init) => {
      const { selections } = JSON.parse(String(init?.body)) as { selections: SelectionInput[] }
      if (++calls === 2) return held.promise
      return availabilityReply(
        selections.map(selection => availabilityRow(selection.key, { refreshing: false })),
        generation,
      )
    }
    const selections = Array.from({ length: 201 }, (_, index) => availabilitySelection(`row-${index}`))
    const observing = observeUsenetAvailability(selections, {
      signal: controller.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    assert.equal(Object.keys(snapshots.at(-1)!.rows).length, 200)
    assert.equal(snapshots.at(-1)!.loading, true)
    generation = 2
    held.resolve(availabilityReply([availabilityRow('row-200', { refreshing: false })], generation))
    await observing
    assert.equal(Object.keys(snapshots.at(-1)!.rows).length, 201)
    assert.equal(snapshots.at(-1)!.loading, false)
    assert.equal(snapshots.at(-1)!.configGeneration, 2)
    assert.equal(calls, 4, 'A generation change between chunks re-reads every requested identity')
  })
})

test('a mismatched snapshot preserves last-known data, reports the missing identity, and stops polling', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    let calls = 0
    globalThis.fetch = async () =>
      availabilityReply([
        availabilityRow('cached', calls++ ? { identity: 'obsolete-identity', refreshing: false } : {}),
      ])
    const observing = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    await pollAvailability(timers)
    await observing
    const row = snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))]
    assert.equal(row.aggregate, 'available')
    assert.equal(row.identity, 'identity:cached')
    assert.equal(row.checked_at, '2026-11-18T10:00:00.000Z')
    assert.equal(row.refreshing, false)
    assert.match(snapshots.at(-1)!.error || '', /requested release/)
    assert.equal(timers.size, 0)
  })
})

test('a row-level refresh failure warns without replacing successful cached hashes', async () => {
  await availabilityFixture(async (timers, snapshots, controller) => {
    globalThis.fetch = async () =>
      availabilityReply([
        availabilityRow('cached', { refreshing: false, refresh_error: 'Fixture row-level refresh failure' }),
      ])
    await observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    const latest = snapshots.at(-1)!
    const row = latest.rows[availabilityKey(availabilitySelection('cached'))]
    assert.equal(row.aggregate, 'available')
    assert.equal(row.hashes[0].state, 'available')
    assert.equal(row.hashes[0].error, undefined)
    assert.equal(row.hashes[0].refresh_error, undefined)
    assert.equal(latest.error, 'Fixture row-level refresh failure')
    assert.equal(row.checked_at, '2026-11-18T10:00:00.000Z')
    assert.equal(timers.size, 0)
  })
})

const polledStatus = (): Status => ({
  results_revision: 'r1',
  running: true,
  progress: 3,
  total: 10,
  message: 'Scanning Show',
  error: null,
  cancelled: false,
  trigger: 'manual',
  source_errors: { sonarr: 'Timed out' },
  last_run: '2026-12-01T10:00:00.000Z',
  next_check: 1_800_000_000,
  webhook_scan: { queued: false, due_at: null, sources: ['sonarr'] },
  usenet_prefetch: { running: true, checked: 1, total: 4, search: { checked: 0, total: 2 } },
})

test('a status poll that reports no change keeps the status already shown', () => {
  const shown = polledStatus()
  assert.equal(keepUnchangedStatus(shown, polledStatus()), shown)
})

test('a status poll that reports any change replaces the status shown', () => {
  const shown = polledStatus()
  const changes: Partial<Status>[] = [
    { progress: 4 },
    { message: 'Scanning Other' },
    { source_errors: {} },
    { source_errors: { sonarr: 'Refused' } },
    { webhook_scan: { queued: true, due_at: null, sources: ['sonarr'] } },
    { webhook_scan: { queued: false, due_at: null, sources: ['sonarr', 'radarr'] } },
    { usenet_prefetch: undefined },
    { usenet_prefetch: { running: true, checked: 1, total: 4, search: { checked: 1, total: 2 } } },
    { settings_changed: true },
  ]
  for (const change of changes) {
    const next = { ...polledStatus(), ...change }
    assert.equal(keepUnchangedStatus(shown, next), next, `${JSON.stringify(change)} must replace the status`)
  }
})

test('the time of the last answered status poll reaches only its own readers', () => {
  const seen: (Date | null)[] = []
  const unsubscribe = subscribeStatusUpdatedAt(() => seen.push(getStatusUpdatedAt()))
  try {
    const answered = new Date('2026-12-07T09:30:00.000Z')
    publishStatusUpdatedAt(answered)
    assert.deepEqual(seen, [answered])
    unsubscribe()
    publishStatusUpdatedAt(new Date('2026-12-07T09:30:10.000Z'))
    assert.equal(seen.length, 1, 'An unsubscribed reader hears nothing more')
    assert.deepEqual(getStatusUpdatedAt(), new Date('2026-12-07T09:30:10.000Z'))
    publishStatusUpdatedAt(null)
    assert.equal(getStatusUpdatedAt(), null, 'Once polling stops, the next session has not been answered yet')
  } finally {
    unsubscribe()
  }
})

const cancelRow = (record_id: string, changes: Partial<DownloadProgress> = {}): DownloadProgress => ({
  record_id,
  protocol: 'torrent',
  client: 'qbittorrent',
  source_hash: record_id.padEnd(40, '0'),
  native_id: record_id,
  phase: 'downloading',
  state: 'downloading',
  category: 'anime',
  labels: [],
  title: 'Show',
  season: 1,
  part: '',
  release_group: 'Group',
  tracker: 'Nyaa',
  size: 100,
  associations: [],
  progress: 0.5,
  downloaded: 50,
  total_size: 100,
  speed: 10,
  capabilities: { pause: true, resume: true, remove: true, remove_files: true },
  updated_at: '2026-12-01T00:00:00.000Z',
  ...changes,
})

/** Answers the download store's progress read with these rows, until the returned restore is called. */
function answerProgress(rows: () => DownloadProgress[]): () => void {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = { setTimeout: () => 1, clearTimeout: () => {}, dispatchEvent: () => true } as unknown as Window &
    typeof globalThis
  globalThis.fetch = async () =>
    Response.json({ ok: true, downloads: Object.fromEntries(rows().map(item => [item.record_id, item])) })
  return () => {
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    invalidateDownloadProgress()
  }
}

test('the bulk-cancel list opens with the live store’s cancelable downloads, named and ordered as the server names them', async () => {
  let rows: DownloadProgress[] = []
  const restore = answerProgress(() => rows)
  const results = [
    { key: 'zeta-1', title: 'Zeta', season: 1 },
    { key: 'movie', title: 'Alpha movie', season: null },
  ] as ResultItem[]
  try {
    await reloadDownloads()
    assert.deepEqual(
      seedCancelList(results),
      { items: [], enabled: {}, known: true },
      'A loaded store with nothing to cancel is known: the dialog shows it is empty, not loading',
    )

    rows = [
      cancelRow('zeta', { title: 'Zeta', associations: [{ key: 'zeta-1', release: 0 }] }),
      cancelRow('alpha', { title: 'Alpha movie', season: null, phase: 'queued', labels: ['Alpha (label)'] }),
      cancelRow('done', { title: 'Beta', phase: 'complete', progress: 1 }),
      cancelRow('fixed', {
        title: 'Gamma',
        capabilities: { pause: false, resume: false, remove: false, remove_files: false },
      }),
    ]
    await reloadDownloads()
    const seeded = seedCancelList(results)
    assert.equal(seeded.known, true, 'A loaded store is enough to show its downloads')
    assert.deepEqual(
      seeded.items.map(item => [item.record_id, item.associations, item.phase]),
      [
        ['alpha', ['Alpha (label)'], 'queued'],
        ['zeta', ['Zeta S01'], 'downloading'],
      ],
      'Only cancelable downloads are listed, by title, with their library titles or else their labels',
    )
    assert.deepEqual(seeded.enabled, { alpha: true, zeta: true }, 'Every listed download starts checked')
  } finally {
    restore()
  }
})

test('a background refresh updates the bulk-cancel list in place and keeps the selection of rows still listed', async () => {
  let rows = [cancelRow('a', { title: 'A' }), cancelRow('b', { title: 'B' }), cancelRow('c', { title: 'C' })]
  const restore = answerProgress(() => rows)
  try {
    await reloadDownloads()
    const seeded = seedCancelList([])
    const edited = { ...seeded, enabled: { ...seeded.enabled, a: false, c: false } }
    const [a, , c] = seeded.items
    const d = { ...a, record_id: 'd', title: 'D' }
    const refreshed = refreshedCancelList(edited, [a, c, d])
    assert.deepEqual(
      refreshed.items.map(item => item.record_id),
      ['a', 'c', 'd'],
      'The refreshed answer replaces the rows, dropping one no longer cancelable and adding a new one',
    )
    assert.deepEqual(
      refreshed.enabled,
      { a: false, c: false, d: true },
      'Rows still listed keep their check; a new row arrives checked',
    )
    assert.equal(refreshed.known, true)
    assert.deepEqual(
      refreshedCancelList(seedCancelList([]), []),
      { items: [], enabled: {}, known: true },
      'An answer with nothing to cancel is still an answer',
    )
    rows = []
    await reloadDownloads()
    assert.deepEqual(
      seedCancelList([]),
      { items: [], enabled: {}, known: true },
      'An emptied store shows the dialog empty, not loading',
    )
  } finally {
    restore()
  }
})

/** A fake browser clock: every timer the stores schedule, with its delay, run only when the test says so. */
function fakeTimers() {
  const pending = new Map<number, { callback: () => void; delay: number }>()
  let next = 0
  const window = {
    setTimeout: (callback: () => void, delay = 0) => {
      pending.set(++next, { callback, delay })
      return next
    },
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined) pending.delete(id)
    },
    dispatchEvent: () => true,
    addEventListener: () => {},
  } as unknown as Window & typeof globalThis
  return {
    window,
    /** The delays of the timers waiting now. */
    delays: () => [...pending.values()].map(timer => timer.delay),
    /** Runs every timer waiting now. */
    runAll: () => {
      const due = [...pending.values()]
      pending.clear()
      for (const timer of due) timer.callback()
    },
  }
}

test('the bulk-job store stops polling a finished job and restarts for a job the status reports running', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const done: DownloadJobStatus = {
    id: 'done-job',
    existing: [],
    targets: [{ key: 'show-1', release: 0 }],
    ok: true,
    finished: true,
    pending: [],
    added: [unit],
    failures: [],
  }
  const running: DownloadJobStatus = { ...done, id: 'other-tab-job', finished: false, pending: [unit], added: [] }
  let jobs: Record<string, DownloadJobStatus> = { latest: done }
  const paths: string[] = []
  globalThis.fetch = async input => {
    const path = String(input)
    paths.push(path)
    return Response.json(jobs[path.slice('/api/download-jobs/'.length)])
  }
  const seen: string[] = []
  const stop = watchDownloadJob(job => seen.push(`${job.id}:${job.finished}`))
  try {
    await settle()
    assert.deepEqual(paths, ['/api/download-jobs/latest'])
    assert.deepEqual(clock.delays(), [], 'A finished job is not polled again')

    observeActiveDownloadJob(null)
    observeActiveDownloadJob('done-job')
    await settle()
    assert.deepEqual(paths, ['/api/download-jobs/latest'], 'A status naming no new job asks nothing')

    jobs = { 'other-tab-job': running }
    observeActiveDownloadJob('other-tab-job')
    await settle()
    assert.deepEqual(paths.slice(1), ['/api/download-jobs/other-tab-job'], 'A job started elsewhere is followed')
    assert.equal(clock.delays().length, 1, 'A running job is polled until it finishes')
    observeActiveDownloadJob('other-tab-job')
    await settle()
    assert.equal(paths.length, 2, 'A status repeating the job followed asks nothing more')

    jobs = { 'other-tab-job': { ...running, finished: true, pending: [], added: [unit] } }
    clock.runAll()
    await settle()
    assert.deepEqual(seen.slice(-3), ['done-job:true', 'other-tab-job:false', 'other-tab-job:true'])
    assert.deepEqual(clock.delays(), [], 'Polling stops again once the job finished')
    assert.equal(paths.length, 3)
  } finally {
    stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('download polling backs off while nothing downloads and returns to its fast pace when the status reports one', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  let rows: DownloadProgress[] = [controlled('idle:done', { phase: 'complete', progress: 1, speed: 0 })]
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json({ ok: true, downloads: Object.fromEntries(rows.map(row => [row.record_id, row])) })
  }
  invalidateDownloadProgress()
  // The status the store starts from, reported before it polls.
  observeActiveDownloads({ count: 0, revision: 'r1', finished: '' })
  const unsubscribe = subscribeDownloads(() => {})
  try {
    await settle()
    assert.equal(reads, 1)
    assert.deepEqual(clock.delays(), [30_000], 'With nothing downloading the next read waits the idle interval')

    observeActiveDownloads({ count: 0, revision: 'r1', finished: '' })
    await settle()
    assert.equal(reads, 1, 'A status reporting nothing new asks the clients nothing')
    assert.deepEqual(clock.delays(), [30_000])

    rows = [...rows, controlled('idle:sent')]
    observeActiveDownloads({ count: 1, revision: 'r2', finished: '' })
    await settle()
    assert.equal(reads, 2, 'A download reported active is read at once')
    assert.deepEqual(clock.delays(), [3000], 'and followed at the fast pace')
    clock.runAll()
    await settle()
    assert.equal(reads, 3)
    assert.deepEqual(clock.delays(), [3000])

    rows = [rows[0], controlled('idle:sent', { phase: 'complete', progress: 1, speed: 0 })]
    observeActiveDownloads({ count: 0, revision: 'r3', finished: '' })
    await settle()
    assert.equal(reads, 4, 'A changed ledger is read at once')
    assert.deepEqual(clock.delays(), [30_000], 'Once nothing downloads, polling backs off again')

    rows = [rows[0]]
    observeActiveDownloads({ count: 0, revision: 'r4', finished: '' })
    await settle()
    assert.equal(reads, 5, 'A removed download is noticed at once')
    assert.equal(getDownloadSnapshot()['idle:sent'], undefined)
    assert.deepEqual(clock.delays(), [30_000])
  } finally {
    unsubscribe()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    invalidateDownloadProgress()
  }
})

/** A fake page whose visibility the test flips; flipping it tells the listeners, as the browser does. */
function fakePage() {
  const page = Object.assign(new EventTarget(), { hidden: false })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { value: page, configurable: true, writable: true })
  const flip = (hidden: boolean) => {
    page.hidden = hidden
    page.dispatchEvent(new Event('visibilitychange'))
  }
  return {
    hide: () => flip(true),
    show: () => flip(false),
    restore: () => {
      if (original) Object.defineProperty(globalThis, 'document', original)
      else delete (globalThis as { document?: unknown }).document
    },
  }
}

test('a polling loop waits for nothing while the page is hidden and reads at once when it is shown', async () => {
  const originalWindow = globalThis.window
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  let reads = 0
  const poll = visiblePoll(async () => {
    reads++
    return 10_000
  })
  try {
    await settle()
    assert.equal(reads, 1, 'The loop reads as soon as it starts')
    assert.deepEqual(clock.delays(), [10_000])

    page.hide()
    assert.deepEqual(clock.delays(), [], 'Hiding the page clears the waiting timer')
    await settle()
    assert.equal(reads, 1, 'A hidden page reads nothing')

    page.show()
    await settle()
    assert.equal(reads, 2, 'Showing the page reads at once')
    assert.deepEqual(clock.delays(), [10_000], 'and the loop goes on at its pace')

    page.show()
    await settle()
    assert.equal(reads, 3, 'Any visibility change that finds the page shown reads at once')
    assert.deepEqual(clock.delays(), [10_000], 'and leaves only the next wait')
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
  }
})

test('a polling loop shown again while a read is on its way reads again as soon as that read is answered', async () => {
  const originalWindow = globalThis.window
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  const answers: ((delay: number) => void)[] = []
  const poll = visiblePoll(() => new Promise<number>(resolve => answers.push(resolve)))
  try {
    assert.equal(answers.length, 1)
    page.hide()
    page.show()
    answers[0](10_000)
    await settle()
    assert.deepEqual(clock.delays(), [0], 'The read asked before the page was shown again is followed at once')
    clock.runAll()
    assert.equal(answers.length, 2)

    page.hide()
    answers[1](10_000)
    await settle()
    assert.deepEqual(clock.delays(), [], 'A read answered while the page is hidden leaves no timer waiting')
    page.show()
    assert.equal(answers.length, 3, 'and showing the page reads at once')
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
  }
})

test('download progress waits for nothing while the page is hidden and reads at once when it is shown', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json({ ok: true, downloads: { 'hidden:moving': controlled('hidden:moving') } })
  }
  invalidateDownloadProgress()
  const unsubscribe = subscribeDownloads(() => {})
  try {
    await settle()
    assert.equal(reads, 1)
    assert.deepEqual(clock.delays(), [3000])

    page.hide()
    assert.deepEqual(clock.delays(), [], 'Hiding the page clears the waiting timer')
    await settle()
    assert.equal(reads, 1, 'A hidden page asks the clients nothing')

    page.show()
    await settle()
    assert.equal(reads, 2, 'Showing the page reads at once')
    assert.deepEqual(clock.delays(), [3000], 'and polling goes on at its pace')

    page.hide()
    clock.runAll()
    await settle()
    assert.equal(reads, 2)
    assert.deepEqual(clock.delays(), [])
  } finally {
    unsubscribe()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    invalidateDownloadProgress()
  }
})

test('Usenet observation waits for nothing while the page is hidden and reads at once when it is shown', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  const controller = new AbortController()
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return availabilityReply([availabilityRow('hidden', { refreshing: reads < 3 })])
  }
  try {
    const observing = observeUsenetAvailability([availabilitySelection('hidden')], {
      signal: controller.signal,
      onSnapshot: () => {},
    })
    await settle()
    assert.equal(reads, 1)
    assert.deepEqual(clock.delays(), [1000], 'A refreshing row is observed again in a second')

    page.hide()
    assert.deepEqual(clock.delays(), [], 'Hiding the page clears the waiting timer')
    await settle()
    assert.equal(reads, 1, 'A hidden page asks nothing')

    page.show()
    await settle()
    assert.equal(reads, 2, 'Showing the page reads at once')
    assert.deepEqual(clock.delays(), [1000])

    page.hide()
    page.show()
    await observing
    assert.equal(reads, 3)
    assert.deepEqual(clock.delays(), [], 'A finished refresh leaves nothing waiting')
  } finally {
    controller.abort()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('the bulk-job store waits for nothing while the page is hidden and reads at once when it is shown', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  const running: DownloadJobStatus = {
    id: 'hidden-job',
    existing: [],
    targets: [{ key: 'show-1', release: 0 }],
    ok: true,
    finished: false,
    pending: [unit],
    added: [],
    failures: [],
  }
  let job = running
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json(job)
  }
  const seen: boolean[] = []
  const stop = watchDownloadJob(update => seen.push(update.finished))
  try {
    observeActiveDownloadJob('hidden-job')
    await settle()
    const first = reads
    assert.deepEqual(clock.delays(), [700], 'A running job is polled at its pace')

    page.hide()
    assert.deepEqual(clock.delays(), [], 'Hiding the page clears the waiting timer')
    await settle()
    assert.equal(reads, first, 'A hidden page asks nothing')

    job = { ...running, finished: true, pending: [], added: [unit] }
    page.show()
    await settle()
    assert.equal(reads, first + 1, 'Showing the page reads at once')
    assert.equal(seen.at(-1), true, 'and catches up with the job finishing meanwhile')
    assert.deepEqual(clock.delays(), [], 'A finished job leaves nothing waiting')
  } finally {
    stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a ledger change the store made itself by reading is not read again when the status reports it', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  let ledger = 'self:1'
  let reads = 0
  const answers: (() => void)[] = []
  let hold = false
  globalThis.fetch = async () => {
    reads++
    // Each read saves the phases it saw, which moves the ledger, and answers with the revision it left.
    ledger = `self:${reads + 1}`
    const answer = Response.json({
      ok: true,
      downloads: { 'self:done': controlled('self:done', { phase: 'complete', progress: 1, speed: 0 }) },
      revision: ledger,
    })
    if (hold) await new Promise<void>(resolve => answers.push(resolve))
    return answer
  }
  invalidateDownloadProgress()
  // The status the store starts from, reported before it polls.
  observeActiveDownloads({ count: 0, revision: 'self:1', finished: 'f' })
  const unsubscribe = subscribeDownloads(() => {})
  try {
    await settle()
    assert.equal(reads, 1)
    observeActiveDownloads({ count: 0, revision: ledger, finished: 'f' })
    await settle()
    assert.equal(reads, 1, 'The revision the read answered with is not news')
    assert.deepEqual(clock.delays(), [30_000])

    hold = true
    invalidateDownloadProgress()
    clock.runAll()
    await settle()
    assert.equal(reads, 2)
    observeActiveDownloads({ count: 0, revision: ledger, finished: 'f' })
    answers.shift()!()
    await settle()
    assert.equal(reads, 2, 'A status naming the revision of the read on its way asks nothing more once it answers')
    assert.deepEqual(clock.delays(), [30_000])

    hold = false
    observeActiveDownloads({ count: 0, revision: 'self:elsewhere', finished: 'f' })
    await settle()
    assert.equal(reads, 3, 'A change made elsewhere is still read at once')
  } finally {
    unsubscribe()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    invalidateDownloadProgress()
  }
})

test('the status poll waits for nothing while the page is hidden and reads at once when it is shown', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  let reads = 0
  let running = false
  let failing = false
  globalThis.fetch = async input => {
    assert.equal(String(input), '/api/status')
    reads++
    if (failing) throw new Error('offline')
    return Response.json({ ...polledStatus(), usenet_prefetch: undefined, running })
  }
  const answered: boolean[] = []
  const failures: unknown[] = []
  const poll = statusPoll({
    asking: () => reads,
    answered: async polled => {
      answered.push(polled.running)
      return true
    },
    failed: error => {
      failures.push(error)
      return true
    },
  })
  try {
    await settle()
    assert.equal(reads, 1, 'The status is read as soon as polling starts')
    assert.deepEqual(clock.delays(), [10_000], 'An idle server is asked again in ten seconds')

    page.hide()
    assert.deepEqual(clock.delays(), [], 'Hiding the page clears the waiting timer')
    clock.runAll()
    await settle()
    assert.equal(reads, 1, 'A hidden page asks nothing')

    running = true
    page.show()
    await settle()
    assert.equal(reads, 2, 'Showing the page reads at once')
    assert.deepEqual(answered, [false, true])
    assert.deepEqual(clock.delays(), [1500], 'A running scan is followed at its faster pace')

    failing = true
    clock.runAll()
    await settle()
    assert.equal(failures.length, 1)
    assert.deepEqual(clock.delays(), [3000], 'A failed read is retried soon')
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('the status poll stops once a read is no longer the current one', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  globalThis.fetch = async () => Response.json(polledStatus())
  const poll = statusPoll({ asking: () => null, answered: async () => false, failed: () => false })
  try {
    await settle()
    assert.deepEqual(clock.delays(), [], 'A superseded read schedules nothing')
  } finally {
    poll.stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('the log poll waits for nothing while the page is hidden and reads at once when it is shown', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  let reads = 0
  globalThis.fetch = async input => {
    assert.equal(String(input), '/api/logs?lines=500')
    reads++
    return Response.json({ lines: [`line ${reads}`], total: reads })
  }
  const shown: string[][] = []
  const poll = logPoll(500, { lines: lines => shown.push(lines), failed: () => {} })
  try {
    await settle()
    assert.equal(reads, 1, 'The log is read as soon as polling starts')
    assert.deepEqual(clock.delays(), [3000])

    page.hide()
    assert.deepEqual(clock.delays(), [], 'Hiding the page clears the waiting timer')
    await settle()
    assert.equal(reads, 1, 'A hidden page asks nothing')

    page.show()
    await settle()
    assert.equal(reads, 2, 'Showing the page reads at once')
    assert.deepEqual(shown, [['line 1'], ['line 2']])
    assert.deepEqual(clock.delays(), [3000], 'and polling goes on at its pace')

    poll.stop()
    clock.runAll()
    page.show()
    await settle()
    assert.equal(reads, 2, 'A stopped poll asks nothing more')
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})
