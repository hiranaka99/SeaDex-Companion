import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { jobResult } from '../shared/download-contracts.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import { refreshedCancelList, remainingCancelList, seedCancelList } from '../frontend/src/bulk-cancel-list.js'
import {
  createDownloadStore,
  currentDownloadAssociations,
  type DownloadStore,
  type DownloadStoreOptions,
} from '../frontend/src/download-store.js'
import {
  type AllDownloadProgress,
  type DownloadControlResult,
  type DownloadJobStatus,
  type DownloadProgress,
  type SelectionInput,
  type UsenetAvailabilityResult,
  SubmissionError,
} from '../frontend/src/api.js'
import type { ResultItem, Status } from '../frontend/src/types.js'
import { keepUnchangedStatus } from '../frontend/src/status-store.js'
import { fakeLiveEvents, fakePage, fakeStatusFeed, type FakePage } from './support/live-stream.js'
import { setImmediate as settle } from 'node:timers/promises'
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

const progressOf = (rows: DownloadProgress[], revision?: string): AllDownloadProgress => ({
  ok: true,
  downloads: Object.fromEntries(rows.map(row => [row.record_id, row])),
  ...(revision ? { revision } : {}),
})

function downloadTab(read: () => Promise<AllDownloadProgress>, control?: DownloadStoreOptions['control']) {
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const feed = fakeStatusFeed()
  const tab = {
    page,
    feed,
    reads: 0,
    store: createDownloadStore({
      events,
      statuses: feed,
      page: page.page,
      read: () => {
        tab.reads++
        return read()
      },
      control,
    }),
  }
  return tab
}

test('one job observer retries connectivity failures and follows the accepted ID', async () => {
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
  const asked: (string | undefined)[] = []
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const store = createBulkJobStore({
    events,
    statuses: fakeStatusFeed(),
    page: page.page,
    read: async id => {
      asked.push(id)
      if (asked.length === 1) throw new Error('Temporary connection failure')
      return finished
    },
  })
  const updates: boolean[] = []
  const result = store.waitForDownloadJob(accepted, job => updates.push(job.finished))
  await settle()
  assert.deepEqual(updates, [false], 'A lost status request must not mark the job failed')
  assert.deepEqual(page.delays(), [700])
  page.run(700)
  assert.deepEqual((await result).added, accepted.pending)
  assert.deepEqual(asked, ['accepted-job', 'accepted-job'])
  assert.deepEqual(updates, [false, true])
})

test('record-keyed snapshot follows control commands even without subscribers', async () => {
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
  let acceptControl!: (value: DownloadControlResult) => void
  let removed = false
  const { store } = downloadTab(
    async () => progressOf(removed ? [] : [row]),
    () => new Promise<DownloadControlResult>(resolve => (acceptControl = resolve)),
  )
  const unsubscribe = store.subscribeDownloads(() => {})
  const command = store.controlDownload(recordId, 'remove', false)
  unsubscribe()
  removed = true
  acceptControl({ ok: true, download: null })
  await command
  assert.equal(store.getDownloadSnapshot()[recordId], undefined, 'A removed record leaves the snapshot')
  const again = store.subscribeDownloads(() => {})
  await settle()
  removed = false
  await store.refreshDownloads()
  assert.equal(store.getDownloadSnapshot()[recordId]?.phase, 'downloading')
  again()
})

test('a progress update changes only its own download; the others keep their objects and the season index', async () => {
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
  const { store } = downloadTab(async () => progressOf(answer))
  const cancelable: boolean[] = []
  const unsubscribe = store.subscribeDownloads(() => void cancelable.push(store.hasCancelableDownload()))
  try {
    answer = [row('active', 'show-1'), row('done', 'other-1', { phase: 'complete', progress: 1, downloaded: 100 })]
    await store.reloadDownloads()
    const done = store.getDownloadSnapshot().done
    const otherSeason = store.getDownloadsBySeason().get('other-1')
    assert.deepEqual(otherSeason, [done], 'Each download is indexed under the season it is associated with')
    assert.equal(store.hasCancelableDownload(), true)

    answer = [row('active', 'show-1', { progress: 0.75, downloaded: 75 }), answer[1]]
    await store.reloadDownloads()
    assert.equal(store.getDownloadSnapshot().done, done, 'An unchanged download keeps its object')
    assert.equal(store.getDownloadsBySeason().get('other-1')?.[0], done)
    assert.equal(store.getDownloadsBySeason().get('show-1')?.[0].downloaded, 75, 'The changed download is re-indexed')
    assert.deepEqual(cancelable, [true, true], 'Whether anything can be cancelled holds across progress updates')

    answer = [row('active', 'show-1', { phase: 'complete', progress: 1, downloaded: 100 }), answer[1]]
    await store.reloadDownloads()
    assert.equal(store.hasCancelableDownload(), false, 'Nothing is cancelable once every download finished')
  } finally {
    unsubscribe()
  }
})

test('download-store subscribers share polling and unsubscribe independently', async () => {
  let reads = 0
  const { store, page } = downloadTab(async () => ({
    ok: true,
    downloads: {},
    unavailable_clients: [++reads % 2 ? 'qbittorrent' : 'sabnzbd'],
  }))
  let firstCalls = 0
  let secondCalls = 0
  const unsubscribeFirst = store.subscribeDownloads(() => void (firstCalls += 1))
  const unsubscribeSecond = store.subscribeDownloads(() => void (secondCalls += 1))
  try {
    await settle()
    assert.equal(reads, 1, 'The readers share one read')
    assert.equal(firstCalls, 1)
    assert.equal(secondCalls, 1)
    assert.deepEqual(page.delays(), [30_000], 'and one poll')
    unsubscribeFirst()
    assert.deepEqual(page.delays(), [30_000], 'which goes on while a reader is left')
    page.run(30_000)
    await settle()
    assert.equal(firstCalls, 1)
    assert.equal(secondCalls, 2)
    unsubscribeSecond()
    assert.deepEqual(page.delays(), [], 'and stops with the last')
  } finally {
    unsubscribeFirst()
    unsubscribeSecond()
  }
})

test('an unchanged download answer keeps the snapshot and notifies nobody', async () => {
  let speed = 10
  const { store } = downloadTab(async () => ({
    ok: true,
    downloads: { 't:record': { record_id: 't:record', speed, associations: [] } as unknown as DownloadProgress },
  }))
  let notified = 0
  const unsubscribe = store.subscribeDownloads(() => void (notified += 1))
  try {
    await store.refreshDownloads()
    const first = store.getDownloadSnapshot()
    assert.equal(notified, 1)
    await store.refreshDownloads()
    assert.equal(notified, 1, 'A repeated answer renders nothing')
    assert.equal(store.getDownloadSnapshot(), first, 'The snapshot object is kept while nothing changed')
    speed = 20
    await store.refreshDownloads()
    assert.equal(notified, 2)
    assert.notEqual(store.getDownloadSnapshot(), first)
  } finally {
    unsubscribe()
  }
})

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

async function withControlledStore(
  rows: DownloadProgress[],
  body: (
    port: {
      answer: (result: DownloadControlResult) => void
      refuse: (reason: string) => void
      controls: () => number
      reads: () => number
      notified: () => number
    },
    store: DownloadStore,
  ) => Promise<void>,
) {
  const waiting: { resolve: (result: DownloadControlResult) => void; reject: (error: Error) => void }[] = []
  let controls = 0
  const tab = downloadTab(
    async () => progressOf(rows),
    () => {
      controls++
      return new Promise<DownloadControlResult>((resolve, reject) => waiting.push({ resolve, reject }))
    },
  )
  let notified = 0
  const unsubscribe = tab.store.subscribeDownloads(() => notified++)
  try {
    await tab.store.reloadDownloads()
    const readsBefore = tab.reads
    await body(
      {
        answer: result => waiting.shift()?.resolve(result),
        refuse: reason => waiting.shift()?.reject(new Error(reason)),
        controls: () => controls,
        reads: () => tab.reads - readsBefore,
        notified: () => notified,
      },
      tab.store,
    )
  } finally {
    unsubscribe()
  }
}

test('Pause shows at once and the store adopts the download the server answers with', async () => {
  const live = controlled('usenet:live')
  await withControlledStore([live], async (port, store) => {
    const before = port.notified()
    const command = store.controlDownload(live.record_id, 'pause')
    const shown = store.getDownloadSnapshot()[live.record_id]
    assert.equal(port.notified(), before + 1, 'The card is told before the server answers')
    assert.equal(shown.phase, 'paused')
    assert.equal(shown.speed, 0)
    assert.deepEqual(shown.capabilities, { pause: false, resume: true, remove: true, remove_files: true })
    assert.equal(store.getDownloadsBySeason().get('show-1')?.[0], shown, 'The season index shows the paused download')
    await settle()
    assert.equal(port.controls(), 1)
    const confirmed = controlled(live.record_id, { phase: 'paused', state: 'Paused', speed: 0, downloaded: 51 })
    port.answer({ ok: true, download: confirmed })
    await command
    assert.deepEqual(store.getDownloadSnapshot()[live.record_id], confirmed, 'The answered download replaces the guess')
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
  await withControlledStore([paused], async (port, store) => {
    const original = store.getDownloadSnapshot()[paused.record_id]
    const command = store.controlDownload(paused.record_id, 'resume')
    assert.equal(store.getDownloadSnapshot()[paused.record_id].phase, 'downloading')
    assert.deepEqual(store.getDownloadSnapshot()[paused.record_id].capabilities, {
      pause: true,
      resume: false,
      remove: true,
      remove_files: true,
    })
    await settle()
    port.refuse('This job is not in the SABnzbd queue anymore.')
    await assert.rejects(command, /not in the SABnzbd queue/)
    assert.equal(store.getDownloadSnapshot()[paused.record_id], original, 'The download returns as it was')
    assert.equal(store.getDownloadsBySeason().get('show-1')?.[0], original)
  })
})

test('Remove hides the download at once and brings it back when the removal fails', async () => {
  const live = controlled('usenet:live')
  await withControlledStore([live], async (port, store) => {
    const original = store.getDownloadSnapshot()[live.record_id]
    const command = store.controlDownload(live.record_id, 'remove', true)
    assert.equal(store.getDownloadSnapshot()[live.record_id], undefined)
    assert.equal(store.getDownloadsBySeason().get('show-1'), undefined)
    assert.equal(store.hasCancelableDownload(), false)
    await settle()
    port.refuse('SABnzbd queue delete failed')
    await assert.rejects(command, /queue delete failed/)
    assert.equal(store.getDownloadSnapshot()[live.record_id], original)
    assert.equal(store.hasCancelableDownload(), true)

    const again = store.controlDownload(live.record_id, 'remove', true)
    await settle()
    port.answer({ ok: true, download: null })
    await again
    assert.equal(store.getDownloadSnapshot()[live.record_id], undefined, 'A confirmed removal stays removed')
  })
})

test('progress reads answered while a control is pending do not undo what the card shows', async () => {
  const live = controlled('usenet:live')
  const other = controlled('usenet:other', { native_id: 'nzo-2', associations: [{ key: 'show-2', release: 0 }] })
  await withControlledStore([live, other], async (port, store) => {
    const command = store.controlDownload(live.record_id, 'pause')
    await store.refreshDownloads()
    assert.equal(port.reads(), 1)
    assert.equal(store.getDownloadSnapshot()[live.record_id].phase, 'paused', 'The pending pause still shows')
    assert.equal(store.getDownloadSnapshot()[other.record_id].phase, 'downloading')
    port.answer({ ok: true, download: controlled(live.record_id, { phase: 'paused', speed: 0 }) })
    await command
    assert.equal(store.getDownloadSnapshot()[live.record_id].phase, 'paused')
    await store.reloadDownloads()
    assert.equal(store.getDownloadSnapshot()[live.record_id].phase, 'downloading', 'Once answered, reads apply again')
  })
})

test('a second control on the same download keeps showing until it is answered, whatever the first one answers', async () => {
  const live = controlled('usenet:live')
  const rows = [live]
  await withControlledStore(rows, async (port, store) => {
    const pause = store.controlDownload(live.record_id, 'pause')
    const resume = store.controlDownload(live.record_id, 'resume')
    assert.equal(store.getDownloadSnapshot()[live.record_id].phase, 'downloading', 'The newest control shows')
    await settle()
    assert.equal(port.controls(), 2)
    const paused = controlled(live.record_id, { phase: 'paused', state: 'Paused', speed: 0, downloaded: 51 })
    port.answer({ ok: true, download: paused })
    await pause
    assert.equal(store.getDownloadSnapshot()[live.record_id].phase, 'downloading', 'The pending Resume still shows')
    rows[0] = paused
    await store.refreshDownloads()
    assert.equal(
      store.getDownloadSnapshot()[live.record_id].phase,
      'downloading',
      'A read that saw the client paused does not undo the pending Resume',
    )
    const resumed = controlled(live.record_id, { downloaded: 60 })
    port.answer({ ok: true, download: resumed })
    await resume
    assert.deepEqual(store.getDownloadSnapshot()[live.record_id], resumed, 'The newest answer is adopted')
  })
})

test('a refused second control returns the download to what the first control answered', async () => {
  const live = controlled('usenet:live')
  const rows = [live]
  await withControlledStore(rows, async (port, store) => {
    const pause = store.controlDownload(live.record_id, 'pause')
    const resume = store.controlDownload(live.record_id, 'resume')
    await settle()
    const paused = controlled(live.record_id, { phase: 'paused', state: 'Paused', speed: 0, downloaded: 51 })
    rows[0] = paused
    port.answer({ ok: true, download: paused })
    await pause
    port.refuse('This job is not in the SABnzbd queue anymore.')
    await assert.rejects(resume, /not in the SABnzbd queue/)
    assert.deepEqual(store.getDownloadSnapshot()[live.record_id], paused, 'The download shows as the Pause left it')
  })
})

test('a refused first control leaves the newer pending control showing', async () => {
  const live = controlled('usenet:live')
  await withControlledStore([live], async (port, store) => {
    const pause = store.controlDownload(live.record_id, 'pause')
    const remove = store.controlDownload(live.record_id, 'remove', false)
    await settle()
    port.refuse('SABnzbd pause failed')
    await assert.rejects(pause, /pause failed/)
    assert.equal(store.getDownloadSnapshot()[live.record_id], undefined, 'The pending Remove still hides the download')
    port.answer({ ok: true, download: null })
    await remove
    assert.equal(store.getDownloadSnapshot()[live.record_id], undefined)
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
  const cuts = [
    {
      episodes: [1],
      cuts: ['01.mkv', '01 (Extended).mkv'].map(file => ({ file, label: file, size: 100 })),
    },
  ]
  assert.deepEqual(
    currentDownloadAssociations({ ...progress, scope: ['01 (Extended).mkv'] }, [
      { key: 'one', releases: [{ ...release, cuts }] },
    ] as ResultItem[]).length,
    1,
    'A download of the chosen cut is the release it was chosen from',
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

test('a download stays on its release after a scan changes the season’s best group or the order of its releases', () => {
  const source_hash = 'a'.repeat(40)
  const release = (part: string, file: string, hash = source_hash) => ({
    part,
    info_hashes: [hash],
    selected_files: [file],
  })
  const other = release('Cour 1', '01.mkv', 'b'.repeat(40))
  const seasonNamed = (key: string, releases: unknown[]) => ({ key, releases }) as ResultItem
  const cours = [release('Cour 1', '01.mkv'), release('Cour 2', '13.mkv')]
  const attached = (scope: string[], refs: number[], seasons: ResultItem[]) =>
    currentDownloadAssociations(
      {
        protocol: 'torrent',
        source_hash,
        scope,
        associations: refs.map(index => ({ key: 'Sonarr:42:1:Old', release: index })),
      } as unknown as DownloadProgress,
      seasons,
    )
  const both = ['01.mkv', '13.mkv']
  const renamed = seasonNamed('Sonarr:42:1:New', [other, ...cours])
  assert.deepEqual(attached(['13.mkv'], [1], [renamed]), [{ key: renamed.key, release: 2 }])
  assert.deepEqual(attached(both, [0, 1], [renamed]), [
    { key: renamed.key, release: 1 },
    { key: renamed.key, release: 2 },
  ])
  const reordered = seasonNamed('Sonarr:42:1:Old', [other, ...cours])
  assert.deepEqual(attached(['13.mkv'], [1], [reordered]), [{ key: reordered.key, release: 2 }])
  assert.deepEqual(attached(both, [0], [seasonNamed('Sonarr:42:1:Old', cours)]), [
    { key: 'Sonarr:42:1:Old', release: 0 },
  ])
  assert.deepEqual(attached(both, [0], [seasonNamed('Sonarr:42:1:New', [other])]), [], 'The torrent was replaced')
  assert.deepEqual(attached(both, [0], [seasonNamed('Sonarr:42:2:Old', cours)]), [], 'Another season')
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
  run: (page: FakePage, snapshots: AvailabilitySnapshot[], controller: AbortController) => Promise<void>,
) {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  try {
    await run(fakePage(), [], controller)
  } finally {
    controller.abort()
    globalThis.fetch = originalFetch
  }
}

const pollAvailability = async (page: FakePage) => {
  assert.deepEqual(page.delays(), [1000], 'A refreshing snapshot schedules an observation')
  page.run(1000)
  await settle()
}

test('cached availability appears before a held refresh and manual refresh retains its timestamp', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
    const held = Promise.withResolvers<Response>()
    const requests: { selections: SelectionInput[]; refresh?: boolean }[] = []
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return requests.length === 1 ? availabilityReply([availabilityRow('cached')]) : held.promise
    }
    const observing = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      page: page.page,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    const cached = snapshots.at(-1)!
    assert.equal(cached.rows[availabilityKey(availabilitySelection('cached'))].aggregate, 'available')
    assert.equal(cached.rows[availabilityKey(availabilitySelection('cached'))].checked_at, '2026-11-18T10:00:00.000Z')
    await pollAvailability(page)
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
      page: page.page,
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
    assert.equal(page.delays().length, 0)
  })
})

test('mixed snapshots poll only refreshing identities without forcing work and stop after a refresh failure', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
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
      page: page.page,
      refresh: true,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('missing'))].aggregate, 'not_checked')
    await pollAvailability(page)
    await observing
    assert.deepEqual(requests, [
      { selections: [availabilitySelection('known'), availabilitySelection('missing')], refresh: true },
      { selections: [availabilitySelection('missing')] },
    ])
    assert.equal(snapshots.at(-1)!.error, 'Fixture provider timed out')
    assert.equal(snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('known'))].aggregate, 'available')
    assert.equal(page.delays().length, 0, 'Failed work does not poll forever')
  })
})

test('connectivity failures keep last-known availability and cancel the refreshing indicator', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
    let calls = 0
    globalThis.fetch = async () => {
      if (++calls === 1) return availabilityReply([availabilityRow('cached')])
      throw new Error('Fixture connection lost')
    }
    const observing = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      page: page.page,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    await pollAvailability(page)
    await observing
    const row = snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))]
    assert.equal(row.aggregate, 'available')
    assert.equal(row.checked_at, '2026-11-18T10:00:00.000Z')
    assert.equal(row.refreshing, false)
    assert.equal(row.refresh_error, 'Fixture connection lost')
    assert.equal(page.delays().length, 0)
  })
})

test('closing an observation clears polling and a replacement ignores the canceled response', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
    const held = Promise.withResolvers<Response>()
    globalThis.fetch = async () => held.promise
    const old = observeUsenetAvailability([availabilitySelection('old')], {
      signal: controller.signal,
      page: page.page,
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
      page: page.page,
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
      page: page.page,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    assert.equal(page.delays().length, 1)
    closing.abort()
    await polling
    assert.equal(page.delays().length, 0)
  })
})

test('a changed config generation discards old rows and re-observes the whole requested scope', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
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
      page: page.page,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    await pollAvailability(page)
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
    assert.equal(page.delays().length, 0)
  })
})

test('search, verify and cancel go out with the first request only and are confirmed before its snapshot', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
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
      page: page.page,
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
    await pollAvailability(page)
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
    assert.equal(page.delays().length, 0)
  })
})

test('a changed config generation discards unverified rows and what the indexers allowed', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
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
      page: page.page,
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
  await availabilityFixture(async (page, snapshots, controller) => {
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
      page: page.page,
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
  await availabilityFixture(async (page, snapshots, controller) => {
    let calls = 0
    globalThis.fetch = async () =>
      availabilityReply([
        availabilityRow('cached', calls++ ? { identity: 'obsolete-identity', refreshing: false } : {}),
      ])
    const observing = observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      page: page.page,
      onSnapshot: snapshot => snapshots.push(snapshot),
    })
    await settle()
    await pollAvailability(page)
    await observing
    const row = snapshots.at(-1)!.rows[availabilityKey(availabilitySelection('cached'))]
    assert.equal(row.aggregate, 'available')
    assert.equal(row.identity, 'identity:cached')
    assert.equal(row.checked_at, '2026-11-18T10:00:00.000Z')
    assert.equal(row.refreshing, false)
    assert.match(snapshots.at(-1)!.error || '', /requested release/)
    assert.equal(page.delays().length, 0)
  })
})

test('a row-level refresh failure warns without replacing successful cached hashes', async () => {
  await availabilityFixture(async (page, snapshots, controller) => {
    globalThis.fetch = async () =>
      availabilityReply([
        availabilityRow('cached', { refreshing: false, refresh_error: 'Fixture row-level refresh failure' }),
      ])
    await observeUsenetAvailability([availabilitySelection('cached')], {
      signal: controller.signal,
      page: page.page,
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
    assert.equal(page.delays().length, 0)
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

test('the bulk-cancel list opens with the live store’s cancelable downloads, named and ordered as the server names them', async () => {
  let rows: DownloadProgress[] = []
  const { store } = downloadTab(async () => progressOf(rows))
  const results = [
    { key: 'zeta-1', title: 'Zeta', season: 1 },
    { key: 'Sonarr:42:2:New', title: 'Rescanned', season: 2 },
    { key: 'Sonarr:43:1:New', title: 'Renamed', season: 1 },
    { key: 'movie', title: 'Alpha movie', season: null },
  ] as ResultItem[]
  await store.reloadDownloads()
  assert.deepEqual(
    seedCancelList(results, store),
    { items: [], enabled: {}, known: true },
    'A loaded store with nothing to cancel is known: the dialog shows it is empty, not loading',
  )

  rows = [
    cancelRow('zeta', { title: 'Zeta', associations: [{ key: 'zeta-1', release: 0 }] }),
    cancelRow('alpha', { title: 'Alpha movie', season: null, phase: 'queued', labels: ['Alpha (label)'] }),
    cancelRow('done', { title: 'Beta', phase: 'complete', progress: 1 }),
    cancelRow('moved', {
      title: 'Omega',
      associations: ['Old', 'New'].map(group => ({ key: `Sonarr:42:2:${group}`, release: 0 })),
    }),
    cancelRow('renamed', {
      title: 'Sigma',
      associations: [{ key: 'Sonarr:43:1:Old', release: 0 }],
      labels: ['Sigma (label)'],
    }),
    cancelRow('fixed', {
      title: 'Gamma',
      capabilities: { pause: false, resume: false, remove: false, remove_files: false },
    }),
  ]
  await store.reloadDownloads()
  const seeded = seedCancelList(results, store)
  assert.equal(seeded.known, true, 'A loaded store is enough to show its downloads')
  assert.deepEqual(
    seeded.items.map(item => [item.record_id, item.associations, item.phase]),
    [
      ['alpha', ['Alpha (label)'], 'queued'],
      ['moved', ['Rescanned S02'], 'downloading'],
      ['renamed', ['Renamed S01'], 'downloading'],
      ['zeta', ['Zeta S01'], 'downloading'],
    ],
    'Only cancelable downloads are listed, by title, with their library titles or else their labels',
  )
  assert.deepEqual(
    seeded.enabled,
    { alpha: true, moved: true, renamed: true, zeta: true },
    'Every listed download starts checked',
  )
})

test('a background refresh updates the bulk-cancel list in place and keeps the selection of rows still listed', async () => {
  let rows = [cancelRow('a', { title: 'A' }), cancelRow('b', { title: 'B' }), cancelRow('c', { title: 'C' })]
  const { store } = downloadTab(async () => progressOf(rows))
  await store.reloadDownloads()
  const seeded = seedCancelList([], store)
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
    refreshedCancelList(seedCancelList([], store), []),
    { items: [], enabled: {}, known: true },
    'An answer with nothing to cancel is still an answer',
  )
  rows = []
  await store.reloadDownloads()
  assert.deepEqual(
    seedCancelList([], store),
    { items: [], enabled: {}, known: true },
    'An emptied store shows the dialog empty, not loading',
  )
})

test('the list read after a cancellation keeps only the downloads that are left, with their checks', async () => {
  const { store } = downloadTab(async () =>
    progressOf(['a', 'b', 'c'].map(id => cancelRow(id, { title: id.toUpperCase() }))),
  )
  await store.reloadDownloads()
  const seeded = seedCancelList([], store)
  const [, b, c] = seeded.items
  const arrived = { ...b, record_id: 'd', title: 'D' }
  const left = remainingCancelList({ ...seeded, enabled: { ...seeded.enabled, c: false } }, [b, c, arrived])
  assert.deepEqual(
    left.items.map(item => item.record_id),
    ['b', 'c'],
    'A download that arrived since is not put up for removal',
  )
  assert.deepEqual(left.enabled, { b: true, c: false })
})

function jobTab(answer: (id: string) => DownloadJobStatus) {
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const feed = fakeStatusFeed()
  const paths: string[] = []
  const store = createBulkJobStore({
    events,
    statuses: feed,
    page: page.page,
    read: async id => {
      paths.push(id ?? 'latest')
      return answer(id ?? 'latest')
    },
  })
  return { page, feed, store, paths }
}

test('the bulk-job store stops polling a finished job and restarts for a job the status reports running', async () => {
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
  const { feed, store, paths, page } = jobTab(id => jobs[id])
  const seen: string[] = []
  const stop = store.watchDownloadJob(job => seen.push(`${job.id}:${job.finished}`))
  try {
    await settle()
    assert.deepEqual(paths, ['latest'])
    assert.deepEqual(page.delays(), [], 'A finished job is not polled again')

    feed.report({ active_download_job_id: null })
    feed.report({ active_download_job_id: 'done-job' })
    await settle()
    assert.deepEqual(paths, ['latest'], 'A status naming no new job asks nothing')

    jobs = { 'other-tab-job': running }
    feed.report({ active_download_job_id: 'other-tab-job' })
    await settle()
    assert.deepEqual(paths.slice(1), ['other-tab-job'], 'A job started elsewhere is followed')
    assert.equal(page.delays().length, 1, 'A running job is polled until it finishes')
    feed.report({ active_download_job_id: 'other-tab-job' })
    await settle()
    assert.equal(paths.length, 2, 'A status repeating the job followed asks nothing more')

    jobs = { 'other-tab-job': { ...running, finished: true, pending: [], added: [unit] } }
    page.runAll()
    await settle()
    assert.deepEqual(seen.slice(-3), ['done-job:true', 'other-tab-job:false', 'other-tab-job:true'])
    assert.deepEqual(page.delays(), [], 'Polling stops again once the job finished')
    assert.equal(paths.length, 3)
  } finally {
    stop()
  }
})

test('the bulk-job store follows the job a status names, switching from one it follows, and reads a watcher only an unknown job', async () => {
  const first: DownloadJobStatus = {
    id: 'first-job',
    existing: [],
    targets: [{ key: 'show-1', release: 0 }],
    ok: true,
    finished: false,
    pending: [unit],
    added: [],
    failures: [],
  }
  const second: DownloadJobStatus = { ...first, id: 'second-job' }
  const jobs: Record<string, DownloadJobStatus> = { latest: first, 'first-job': first, 'second-job': second }
  const { feed, store, paths, page } = jobTab(id => jobs[id])
  const seen: string[] = []
  const stops = [store.watchDownloadJob(job => seen.push(`one:${job.id}`))]
  try {
    stops.push(store.watchDownloadJob(job => seen.push(`two:${job.id}`)))
    await settle()
    await settle()
    assert.deepEqual(
      paths,
      ['latest', 'first-job'],
      'A watcher joining before any job is known reads once more, after the read on its way',
    )
    stops.push(store.watchDownloadJob(job => seen.push(`three:${job.id}`)))
    await settle()
    assert.equal(paths.length, 2, 'A watcher joining once the job is known is handed it, and reads nothing')
    assert.deepEqual(seen, ['one:first-job', 'two:first-job', 'three:first-job'])

    feed.report({ active_download_job_id: 'first-job' })
    await settle()
    assert.equal(paths.length, 2, 'A status naming the job a read found running asks nothing more')
    assert.deepEqual(page.delays(), [700])

    feed.report({ active_download_job_id: 'second-job' })
    await settle()
    assert.deepEqual(paths.slice(2), ['second-job'], 'A status naming another running job switches')
    assert.deepEqual(page.delays(), [700], 'and polls that job alone')
    page.runAll()
    await settle()
    assert.deepEqual(paths.slice(3), ['second-job'])
  } finally {
    for (const stop of stops) stop()
  }
})

test('download polling backs off while nothing downloads and returns to its fast pace when the status reports one', async () => {
  let rows: DownloadProgress[] = [controlled('idle:done', { phase: 'complete', progress: 1, speed: 0 })]
  let revision = 'r1'
  const tab = downloadTab(async () => progressOf(rows, revision))
  const { feed, store, page } = tab
  const unsubscribe = store.subscribeDownloads(() => {})
  try {
    await settle()
    assert.equal(tab.reads, 1)
    assert.deepEqual(page.delays(), [30_000], 'With nothing downloading the next read waits the idle interval')

    feed.report({ active_downloads: { count: 0, revision: 'r1', finished: '' } })
    await settle()
    assert.equal(tab.reads, 1, 'A status reporting nothing new asks the clients nothing')
    assert.deepEqual(page.delays(), [30_000])

    rows = [...rows, controlled('idle:sent')]
    revision = 'r2'
    feed.report({ active_downloads: { count: 1, revision: 'r2', finished: '' } })
    await settle()
    assert.equal(tab.reads, 2, 'A download reported active is read at once')
    assert.deepEqual(page.delays(), [3000], 'and followed at the fast pace')
    page.runAll()
    await settle()
    assert.equal(tab.reads, 3)
    assert.deepEqual(page.delays(), [3000])

    rows = [rows[0], controlled('idle:sent', { phase: 'complete', progress: 1, speed: 0 })]
    revision = 'r3'
    feed.report({ active_downloads: { count: 0, revision: 'r3', finished: '' } })
    await settle()
    assert.equal(tab.reads, 4, 'A changed ledger is read at once')
    assert.deepEqual(page.delays(), [30_000], 'Once nothing downloads, polling backs off again')

    rows = [rows[0]]
    revision = 'r4'
    feed.report({ active_downloads: { count: 0, revision: 'r4', finished: '' } })
    await settle()
    assert.equal(tab.reads, 5, 'A removed download is noticed at once')
    assert.equal(store.getDownloadSnapshot()['idle:sent'], undefined)
    assert.deepEqual(page.delays(), [30_000])
    assert.equal(feed.followed(), true, 'The store follows the status while it has readers')
    unsubscribe()
    assert.equal(feed.followed(), false, 'and stops once the last leaves')
  } finally {
    unsubscribe()
  }
})

test('a download reported active while a progress read is on its way waits for that read, then polls at the fast pace', async () => {
  const answers: (() => void)[] = []
  const tab = downloadTab(async () => {
    await new Promise<void>(resolve => answers.push(resolve))
    return progressOf([controlled('sent:one')], 'r1')
  })
  const { feed, store, page } = tab
  const unsubscribe = store.subscribeDownloads(() => {})
  try {
    await settle()
    assert.equal(tab.reads, 1)
    feed.report({ active_downloads: { count: 1, revision: 'r1', finished: '' } })
    answers.shift()!()
    await settle()
    await settle()
    assert.equal(tab.reads, 1, 'The read on its way shows the download; no second read follows it')
    assert.deepEqual(page.delays(), [3000], 'and the download is followed at the fast pace')
  } finally {
    unsubscribe()
  }
})

test('Usenet observation waits for nothing while the page is hidden and reads at once when it is shown', async () => {
  const page = fakePage()
  const controller = new AbortController()
  const originalFetch = globalThis.fetch
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return availabilityReply([availabilityRow('hidden', { refreshing: reads < 3 })])
  }
  try {
    const observing = observeUsenetAvailability([availabilitySelection('hidden')], {
      signal: controller.signal,
      onSnapshot: () => {},
      page: page.page,
    })
    await settle()
    assert.equal(reads, 1)
    assert.deepEqual(page.delays(), [1000], 'A refreshing row is observed again in a second')

    page.hide()
    assert.deepEqual(page.delays(), [], 'Hiding the page clears the waiting timer')
    await settle()
    assert.equal(reads, 1, 'A hidden page asks nothing')

    page.show()
    await settle()
    assert.equal(reads, 2, 'Showing the page reads at once')
    assert.deepEqual(page.delays(), [1000])

    page.hide()
    page.show()
    await observing
    assert.equal(reads, 3)
    assert.deepEqual(page.delays(), [], 'A finished refresh leaves nothing waiting')
  } finally {
    controller.abort()
    globalThis.fetch = originalFetch
  }
})

test('a ledger change the store made itself by reading is not read again when the status reports it', async () => {
  let ledger = 'self:1'
  const answers: (() => void)[] = []
  let hold = false
  const tab = downloadTab(async () => {
    ledger = `self:${tab.reads + 1}`
    const answer = progressOf([controlled('self:done', { phase: 'complete', progress: 1, speed: 0 })], ledger)
    if (hold) await new Promise<void>(resolve => answers.push(resolve))
    return answer
  })
  const { feed, store, page } = tab
  const unsubscribe = store.subscribeDownloads(() => {})
  try {
    await settle()
    assert.equal(tab.reads, 1)
    feed.report({ active_downloads: { count: 0, revision: ledger, finished: 'f' } })
    await settle()
    assert.equal(tab.reads, 1, 'The revision the read answered with is not news')
    assert.deepEqual(page.delays(), [30_000])

    hold = true
    store.invalidateDownloadProgress()
    page.runAll()
    await settle()
    assert.equal(tab.reads, 2)
    feed.report({ active_downloads: { count: 0, revision: ledger, finished: 'f' } })
    answers.shift()!()
    await settle()
    assert.equal(tab.reads, 2, 'A status naming the revision of the read on its way asks nothing more once it answers')
    assert.deepEqual(page.delays(), [30_000])

    hold = false
    feed.report({ active_downloads: { count: 0, revision: 'self:elsewhere', finished: 'f' } })
    await settle()
    assert.equal(tab.reads, 3, 'A change made elsewhere is still read at once')
  } finally {
    unsubscribe()
  }
})

function liveDownloadTab(t: TestContext, shown: DownloadProgress, reachable = true) {
  const { page, events, stream } = fakeLiveEvents()
  const feed = fakeStatusFeed()
  const server = { progress: progressOf([shown], 'boot:5'), held: null as Promise<void> | null, reachable }
  let refuse!: (error: Error) => void
  const store = createDownloadStore({
    events,
    statuses: feed,
    page: page.page,
    read: async () => {
      const { progress, held, reachable } = server
      await held
      if (!reachable) throw new TypeError('Failed to fetch')
      return progress
    },
    control: () => new Promise<DownloadControlResult>((_resolve, reject) => (refuse = reject)),
  })
  t.after(store.subscribeDownloads(() => {}))
  return {
    store,
    page,
    stream,
    server,
    refuse: (error: Error) => refuse(error),
    async status(count = 0) {
      const { revision = '' } = server.progress
      feed.report({ active_downloads: { count, revision, finished: 'boot:1' } })
      await settle()
    },
  }
}

const pausedJob = controlled('job', {
  phase: 'paused',
  state: 'Paused',
  speed: 0,
  capabilities: { pause: false, resume: true, remove: true, remove_files: true },
})

test('a refused Pause shows the download as the server last reported it, not as it was before the click', async t => {
  const tab = liveDownloadTab(t, controlled('job', { progress: 0.99 }))
  await settle()
  tab.stream().open()
  await tab.status(1)
  const pausing = tab.store.controlDownload('job', 'pause')

  tab.server.progress = progressOf([controlled('job', { phase: 'complete', progress: 1, speed: 0 })], 'boot:6')
  tab.stream().send('downloads', tab.server.progress)
  await tab.status()
  tab.refuse(new Error('This job is not in the SABnzbd queue anymore.'))
  await assert.rejects(pausing)
  await settle()
  assert.equal(tab.store.getDownloadSnapshot().job.phase, 'complete')
})

test('a refused control does not lose the read of a download removed in another tab', async t => {
  const tab = liveDownloadTab(t, pausedJob)
  await settle()
  tab.stream().open()
  await tab.status()

  const answer = Promise.withResolvers<void>()
  tab.server.progress = progressOf([], 'boot:6')
  tab.server.held = answer.promise
  await tab.status()
  const resuming = tab.store.controlDownload('job', 'resume')
  tab.refuse(new Error('Download record not found.'))
  await assert.rejects(resuming)
  answer.resolve()
  await settle()
  await tab.status()
  assert.equal(tab.store.getDownloadSnapshot().job, undefined)
})

test('a download removed in another tab as this page loads leaves it once the first status names the change', async t => {
  const tab = liveDownloadTab(t, pausedJob)
  await settle()
  tab.stream().open()
  assert.deepEqual(Object.keys(tab.store.getDownloadSnapshot()), ['job'])
  tab.server.progress = progressOf([], 'boot:6')
  await tab.status()
  assert.deepEqual(tab.store.getDownloadSnapshot(), {})
})

test('a first status from before the phases the starting read saved asks for no second read', async () => {
  const answers: (() => void)[] = []
  const tab = downloadTab(async () => {
    await new Promise<void>(resolve => answers.push(resolve))
    return progressOf([pausedJob], 'boot:6')
  })
  const unsubscribe = tab.store.subscribeDownloads(() => {})
  try {
    tab.feed.report({ active_downloads: { count: 0, revision: 'boot:5', finished: 'boot:1' } })
    answers.shift()!()
    await settle()
    assert.equal(tab.reads, 1)
  } finally {
    unsubscribe()
  }
})

test('download progress that failed to load is read again although the event stream connected meanwhile', async t => {
  const tab = liveDownloadTab(t, pausedJob, false)
  await settle()
  assert.equal(tab.store.downloadsLoaded(), false)
  tab.server.reachable = true
  tab.stream().open(60_000)
  tab.page.run(30_000)
  await settle()
  assert.equal(tab.store.downloadsLoaded(), true)
})

const batchJob = (id: string, finished: boolean): DownloadJobStatus => ({
  id,
  existing: [],
  targets: [{ key: 'show-1', release: 0 }],
  ok: true,
  finished,
  pending: finished ? [] : [unit],
  added: finished ? [unit] : [],
  failures: [],
})

/** A batch followed in a tab that is then hidden, while the batch ends and another tab sends one release. */
async function overtakenBatch(t: TestContext) {
  const { page, events, stream } = fakeLiveEvents()
  const feed = fakeStatusFeed()
  const jobs = new Map([['batch', batchJob('batch', false)]])
  let answers: Promise<void> | null = null
  const store = createBulkJobStore({
    events,
    statuses: feed,
    page: page.page,
    read: async id => {
      const job = id ? jobs.get(id) : [...jobs.values()].at(-1)
      await answers
      if (!job) throw new SubmissionError('Download job not found', null, 404)
      return job
    },
  })
  const watched: string[] = []
  t.after(store.watchDownloadJob(job => watched.push(`${job.id}:${job.finished}`)))
  stream().open()
  await settle()
  const followed = store.followDownloadJob('batch')
  await settle()
  page.hide()
  jobs.set('batch', batchJob('batch', true))
  jobs.set('single', batchJob('single', false))
  const { promise, resolve } = Promise.withResolvers<void>()
  answers = promise
  watched.length = 0
  return {
    page,
    stream,
    feed,
    jobs,
    followed,
    watched,
    async release() {
      answers = null
      resolve()
      await settle()
    },
  }
}

test('a batch that finished while its tab was hidden settles although the status names a newer send first', async t => {
  const tab = await overtakenBatch(t)
  tab.page.show()
  tab.feed.report({ active_download_job_id: 'single' })
  await tab.release()
  assert.equal((await tab.followed).id, 'batch')
  assert.deepEqual(tab.watched, ['single:false'], 'the banner goes on with the newest job')
})

test("a batch that finished while its tab was hidden settles although a newer send's event overtakes its read", async t => {
  const tab = await overtakenBatch(t)
  tab.page.show()
  tab.stream().open()
  tab.stream().send('download_job', batchJob('single', false))
  await tab.release()
  assert.equal((await tab.followed).id, 'batch')
  assert.deepEqual(tab.watched, ['single:false'])
})

test('a followed batch the server no longer keeps ends as a failure', async t => {
  const tab = await overtakenBatch(t)
  tab.jobs.delete('batch')
  tab.page.show()
  await tab.release()
  tab.page.run(700)
  await assert.rejects(tab.followed, /no longer keeps the outcome of this batch/)
})
