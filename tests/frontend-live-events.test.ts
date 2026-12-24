import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle, setTimeout as pause } from 'node:timers/promises'
import type { DownloadJobStatus } from '../frontend/src/api.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import type { LiveEventName } from '../shared/contracts.js'
import { createLiveEvents } from '../frontend/src/live-events.js'
import { logPoll } from '../frontend/src/log-poll.js'
import { createStatusStore } from '../frontend/src/status-store.js'
import { FakeEventSource, fakeLiveEvents, fakePage, fakeStatusFeed, idleStatus } from './support/live-stream.js'

const status = (message: string) => idleStatus({ running: true, message })

function statusReads() {
  const reads = {
    count: 0,
    read: async () => status(`Read ${++reads.count}`),
  }
  return reads
}

test('the event stream opens with its first event reader and closes with its last', () => {
  const { events, opened } = fakeLiveEvents()
  const stopFirst = events.subscribe('status', () => undefined)
  const stopSecond = events.subscribe('status', () => undefined)
  assert.equal(opened.length, 1, 'readers share one stream')
  assert.equal(opened[0].url, '/api/events')
  stopFirst()
  assert.equal(opened[0].closed, false)
  stopSecond()
  assert.equal(opened[0].closed, true)
})

test('the event client delivers each event to its readers and reports whether the stream is connected', t => {
  const { page, events, stream } = fakeLiveEvents()
  const seen: string[] = []
  const connections: boolean[] = []
  t.after(events.subscribeConnection(() => connections.push(events.connected())))
  t.after(events.subscribe('status', polled => seen.push(polled.message)))
  assert.equal(events.connected(), false)
  stream().open()
  stream().send('status', status('Resolving: Frieren'))
  stream().fail()
  page.run(1000)
  stream().open()
  assert.deepEqual(seen, ['Resolving: Frieren'])
  assert.deepEqual(connections, [true, false, true])
})

test('a browser without EventSource never connects', () => {
  const events = createLiveEvents(() => null, { channel: () => null, page: fakePage().page })
  const stop = events.subscribe('status', () => undefined)
  assert.equal(events.connected(), false)
  stop()
})

test('a stream connects only once it delivers, so one that opens but delivers nothing in time leaves polling on and is opened again', async t => {
  const { page, events, opened, stream } = fakeLiveEvents()
  const reads = statusReads()
  t.after(createStatusStore({ events, page: page.page, read: reads.read }).subscribeStatus({ take: () => undefined }))
  await settle()
  assert.equal(reads.count, 1)

  stream().openSilently()
  assert.equal(events.connected(), false, 'an open stream that delivered nothing is not connected')
  assert.deepEqual(page.delays(), [1500, 30_000], 'the status is still polled, and the stream is watched')
  page.run(1500)
  await settle()
  assert.equal(reads.count, 2, 'polling goes on')

  page.run(30_000)
  assert.equal(opened[0].closed, true, 'a stream silent for longer than the heartbeat allows is closed')
  assert.deepEqual(page.delays(), [1000, 1500], 'and opened again after a pause')
  page.run(1000)
  assert.equal(opened.length, 2)
})

test('a connected stream that misses its heartbeat is treated as down: polling starts at once', async t => {
  const { page, events, opened, stream } = fakeLiveEvents()
  const reads = statusReads()
  t.after(createStatusStore({ events, page: page.page, read: reads.read }).subscribeStatus({ take: () => undefined }))
  await settle()

  stream().open(10_000)
  assert.equal(events.connected(), true)
  assert.deepEqual(
    page.delays(),
    [15_000],
    'the heartbeat names its interval, and the stream may stay silent half again',
  )
  stream().send('status', status('Resolving: Frieren'))
  assert.deepEqual(page.delays(), [15_000], 'every event restarts the watch')
  page.run(15_000)
  await settle()
  assert.equal(events.connected(), false)
  assert.equal(opened[0].closed, true)
  assert.equal(reads.count, 2, 'the status is read at once')
  assert.deepEqual(page.delays(), [1000, 1500])
})

test('a stream that keeps failing is opened again after longer and longer pauses, up to a minute', t => {
  const { page, events, opened, stream } = fakeLiveEvents()
  t.after(events.subscribe('status', () => undefined))
  const pauses: number[] = []
  for (let attempt = 0; attempt < 8; attempt++) {
    stream().fail(attempt % 2 === 0)
    pauses.push(...page.delays())
    page.run(page.delays()[0])
  }
  assert.deepEqual(pauses, [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000])
  assert.equal(opened.length, 9)
  assert.ok(
    opened.slice(0, -1).every(source => source.closed),
    'each failed stream is closed, never left to retry',
  )
})

test('the pauses start afresh once a stream has stayed connected for a heartbeat', t => {
  const { page, events, stream } = fakeLiveEvents()
  t.after(events.subscribe('status', () => undefined))
  stream().fail()
  page.run(1000)
  stream().fail()
  page.run(2000)
  stream().open()
  stream().fail()
  assert.deepEqual(page.delays(), [4000], 'a stream that drops as soon as it delivers keeps the pauses growing')
  page.run(4000)
  stream().open()
  stream().heartbeat()
  stream().fail()
  assert.deepEqual(page.delays(), [1000], 'one that delivered a heartbeat after connecting starts them afresh')
})

test('the last reader leaving stops the watch and any pending reopen', () => {
  const { page, events, opened, stream } = fakeLiveEvents()
  const stopWatched = events.subscribe('status', () => undefined)
  stream().open()
  assert.deepEqual(page.delays(), [30_000])
  stopWatched()
  assert.deepEqual(page.delays(), [])

  const stopRetrying = events.subscribe('status', () => undefined)
  stream().fail(true)
  stopRetrying()
  assert.deepEqual(page.delays(), [])
  assert.equal(opened.length, 2)
  assert.equal(page.listening(), 0, 'and the page is no longer watched')
})

test('a hidden page opens no failed stream again until it is shown, and showing it opens one at once', t => {
  const { page, events, opened, stream } = fakeLiveEvents()
  t.after(events.subscribe('status', () => undefined))
  stream().open()
  page.hide()
  stream().fail()
  assert.deepEqual(page.delays(), [], 'nothing waits to open the stream in a hidden page')
  page.show()
  assert.equal(opened.length, 2, 'showing the page opens the stream at once')
})

const bulkJob = (id: string, settled: number): DownloadJobStatus => {
  const units = [1, 2, 3].map(index => ({
    unit_id: `torrent:${index}`,
    protocol: 'torrent' as const,
    source_hash: String(index),
    label: `Unit ${index}`,
    selections: [{ key: 'show-1', release: 0 }],
  }))
  return {
    ok: true,
    id,
    finished: settled === units.length,
    pending: units.slice(settled),
    added: units.slice(0, settled),
    failures: [],
    existing: [],
    targets: [{ key: 'show-1', release: 0 }],
  }
}

function fakeJobReads(jobs: Record<string, DownloadJobStatus>) {
  const asked: string[] = []
  return {
    asked,
    read: async (id?: string) => {
      asked.push(id ?? 'latest')
      return jobs[id ?? 'latest']
    },
  }
}

const progress = (job: DownloadJobStatus) => `${job.id}:${job.added.length}${job.finished ? ':finished' : ''}`

test('download_job events reach the bulk-job store as poll answers do, and a repeated event notifies nobody', async t => {
  const { page, events, stream } = fakeLiveEvents()
  const jobs = fakeJobReads({ latest: bulkJob('earlier-job', 3) })
  const feed = fakeStatusFeed()
  const store = createBulkJobStore({ events, statuses: feed, page: page.page, read: jobs.read })
  const seen: string[] = []
  t.after(store.watchDownloadJob(job => seen.push(progress(job))))
  await settle()
  assert.deepEqual(jobs.asked, ['latest'], 'the latest job is read at once, before the stream connects')
  stream().open()
  stream().send('download_job', bulkJob('earlier-job', 3))
  stream().send('download_job', bulkJob('other-tab-job', 0))
  feed.report({ active_download_job_id: 'other-tab-job' })
  stream().send('download_job', bulkJob('other-tab-job', 1))
  stream().send('download_job', bulkJob('other-tab-job', 1))
  stream().send('download_job', bulkJob('other-tab-job', 2))
  stream().send('download_job', bulkJob('other-tab-job', 3))
  stream().send('download_job', bulkJob('other-tab-job', 3))
  await settle()
  assert.deepEqual(seen, [
    'earlier-job:3:finished',
    'other-tab-job:0',
    'other-tab-job:1',
    'other-tab-job:2',
    'other-tab-job:3:finished',
  ])
  assert.equal(jobs.asked.length, 1, 'nothing is read while the stream is connected')
  assert.deepEqual(page.delays(), [30_000], 'only the watch on the stream waits')
})

test('a job followed after its events arrived resolves without a read', async t => {
  const { page, events, stream } = fakeLiveEvents()
  const jobs = fakeJobReads({ latest: bulkJob('earlier-job', 3) })
  const store = createBulkJobStore({ events, statuses: fakeStatusFeed(), page: page.page, read: jobs.read })
  t.after(store.watchDownloadJob(() => undefined))
  await settle()
  stream().open()
  for (const settled of [0, 1, 2, 3]) stream().send('download_job', bulkJob('new-job', settled))
  const followed: string[] = []
  const finished = await store.followDownloadJob('new-job', job => followed.push(progress(job)))
  assert.equal(progress(finished), 'new-job:3:finished')
  assert.deepEqual(followed, ['new-job:3:finished'])

  const next = store.followDownloadJob('next-job', job => followed.push(progress(job)))
  stream().send('download_job', bulkJob('next-job', 0))
  stream().send('download_job', bulkJob('next-job', 3))
  assert.equal(progress(await next), 'next-job:3:finished')
  assert.deepEqual(jobs.asked, ['latest'], 'a followed job is read only while the stream is down')
})

const FAST = { electionMs: 30, beaconMs: 30, leaderTimeoutMs: 120 }

async function until(condition: () => boolean, what: string) {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited >= 2000) assert.fail('Timed out waiting until ' + what)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

let channels = 0

function fakeTabs(count: number, optIns: string[] = []) {
  const name = `seadex-live-events-test-${++channels}`
  const opened: FakeEventSource[] = []
  const tabs = Array.from({ length: count }, (_, index) => {
    const own: FakeEventSource[] = []
    const page = fakePage({ running: true })
    let cut = false
    const events = createLiveEvents(
      url => {
        const source = new FakeEventSource(url)
        own.push(source)
        opened.push(source)
        return source
      },
      {
        channel: () => {
          const channel = new BroadcastChannel(name)
          return {
            postMessage: (message: unknown) => {
              if (!cut) channel.postMessage(message)
            },
            set onmessage(listener: ((event: MessageEvent) => void) | null) {
              channel.onmessage = listener && (event => !cut && listener(event))
            },
            close: () => channel.close(),
          }
        },
        page: page.page,
        optIns: optIns as LiveEventName[],
        ...FAST,
      },
    )
    return {
      index,
      page,
      events,
      opened: own,
      stream: () => own.find(source => !source.closed),
      close: page.close,
      hide: page.hide,
      show: page.show,
      crash: () => (cut = true),
    }
  })
  return {
    tabs,
    open: () => opened.filter(source => !source.closed),
    leader: () => {
      const leaders = tabs.filter(tab => tab.stream())
      assert.equal(leaders.length, 1, 'one tab holds the stream')
      return leaders[0]
    },
  }
}

function followStatus(tabs: ReturnType<typeof fakeTabs>['tabs']) {
  const seen = tabs.map(() => [] as string[])
  const stops = tabs.map(tab => tab.events.subscribe('status', polled => seen[tab.index].push(polled.message)))
  return { seen, stop: () => stops.forEach(stop => stop()) }
}

test('open tabs elect one leader that holds the only event stream and passes every event to the others', async () => {
  const { tabs, open, leader } = fakeTabs(3)
  const { seen, stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    await pause(100)
    assert.equal(open().length, 1, 'three tabs hold one stream')
    leader().stream()?.open()
    await until(() => tabs.every(tab => tab.events.connected()), 'every tab sees the stream connected')
    leader().stream()?.send('status', status('Resolving: Frieren'))
    await until(() => seen.every(messages => messages.length === 1), 'every tab is given the event')
    assert.deepEqual(seen, [['Resolving: Frieren'], ['Resolving: Frieren'], ['Resolving: Frieren']])
  } finally {
    stop()
  }
})

test('the stream drops for every tab when it drops for the leader, so each polls meanwhile', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const stream = leader().stream() as FakeEventSource
    stream.open()
    await until(() => tabs.every(tab => tab.events.connected()), 'both tabs see the stream connected')
    stream.fail(true)
    await until(() => tabs.every(tab => !tab.events.connected()), 'both tabs see the stream down')
  } finally {
    stop()
  }
})

test('closing the leader tab hands the stream to another tab, which resumes from the last event id', async () => {
  const { tabs, open, leader } = fakeTabs(3)
  const { seen, stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    const stream = first.stream() as FakeEventSource
    stream.open()
    stream.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(status('Before')), lastEventId: '41' }))
    await until(() => seen.every(messages => messages.includes('Before')), 'every tab is given the event')

    first.close()
    assert.equal(stream.closed, true, 'the closing tab ends its stream')
    await until(() => open().length === 1, 'another tab takes the stream over')
    await pause(100)
    assert.equal(open().length, 1)
    const next = leader()
    assert.notEqual(next, first)
    assert.equal(next.stream()?.url, '/api/events?last_event_id=41', 'the new stream resumes after the last event')

    next.stream()?.open()
    next.stream()?.send('status', status('After'))
    const others = tabs.filter(tab => tab !== first)
    await until(() => others.every(tab => seen[tab.index].includes('After')), 'the remaining tabs are given events')
    assert.ok(others.every(tab => tab.events.connected()))
  } finally {
    stop()
  }
})

test('a leader whose readers all leave, as at sign-out, ends its stream and another tab takes over', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const stops = tabs.map(tab => tab.events.subscribe('status', () => undefined))
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    const stream = first.stream() as FakeEventSource
    stops[first.index]()
    assert.equal(stream.closed, true, 'the signed-out tab holds no stream')
    await until(() => open().length === 1, 'the other tab opens its own')
    assert.notEqual(leader(), first)
  } finally {
    stops.forEach(stop => stop())
  }
})

test('a leader that falls silent without a word is replaced once its silence outlasts the timeout', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    first.crash()
    await until(() => tabs.some(tab => tab !== first && tab.stream()), 'the other tab opens its own stream')
  } finally {
    stop()
  }
})

test("a follower tells its leader went silent by its page's clock", async () => {
  const endpoints = new Set<{ cut: boolean; listener: ((event: MessageEvent) => void) | null }>()
  const tab = () => {
    const endpoint = { cut: false, listener: null as ((event: MessageEvent) => void) | null }
    const page = fakePage()
    const opened: FakeEventSource[] = []
    const events = createLiveEvents(
      url => {
        const source = new FakeEventSource(url)
        opened.push(source)
        return source
      },
      {
        page: page.page,
        electionMs: 150,
        beaconMs: 1000,
        leaderTimeoutMs: 3000,
        channel: () => {
          endpoints.add(endpoint)
          return {
            postMessage: (data: unknown) => {
              if (endpoint.cut) return
              for (const other of endpoints)
                if (other !== endpoint && !other.cut)
                  queueMicrotask(() => other.listener?.(new MessageEvent('message', { data })))
            },
            set onmessage(listener: ((event: MessageEvent) => void) | null) {
              endpoint.listener = listener
            },
            close: () => void endpoints.delete(endpoint),
          }
        },
      },
    )
    const stop = events.subscribe('status', () => undefined)
    return { page, opened, stop, crash: () => (endpoint.cut = true) }
  }
  const leader = tab()
  leader.page.run(150)
  assert.equal(leader.opened.length, 1, 'the only tab leads')
  const follower = tab()
  await settle()
  assert.equal(follower.opened.length, 0, 'a second tab follows the leader that answered its claim')
  try {
    leader.crash()
    follower.page.advance(3000)
    follower.page.run(1000)
    await settle()
    assert.ok(!follower.page.delays().includes(150), 'a leader silent for no longer than the timeout is still followed')

    follower.page.advance(1)
    follower.page.run(1000)
    await settle()
    follower.page.run(150)
    assert.equal(follower.opened.length, 1, 'one silent for longer is replaced')
  } finally {
    leader.stop()
    follower.stop()
  }
})

test("a follower's interest in an opt-in event reaches the leader's stream, and leaves it with the follower", async () => {
  const { tabs, open, leader } = fakeTabs(2, ['line'])
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    await pause(100)
    const first = leader()
    assert.equal(first.stream()?.url, '/api/events', 'nothing opt-in is asked for while no tab wants it')
    const follower = tabs.find(tab => tab !== first) as (typeof tabs)[number]
    const lines: unknown[] = []
    const stopLines = follower.events.subscribe('line' as LiveEventName, line => lines.push(line))
    await until(() => first.stream()?.url === '/api/events?opt_in=line', "the leader's stream asks for it")
    assert.equal(open().length, 1, 'the leader swaps its stream rather than adding one')
    first.stream()?.open()
    first.stream()?.dispatchEvent(new MessageEvent('line', { data: '"a line"', lastEventId: '7' }))
    await until(() => lines.length === 1, 'the follower is given the opt-in event')
    assert.deepEqual(lines, ['a line'])

    stopLines()
    await until(() => first.stream()?.url === '/api/events?last_event_id=7', 'the interest leaves the stream')
  } finally {
    stop()
  }
})

test('hiding one tab stops that tab polling, while the tab still shown polls on', async () => {
  const { tabs, open } = fakeTabs(2)
  const reads = tabs.map(() => 0)
  const stops = tabs.map(tab =>
    createStatusStore({
      events: tab.events,
      page: tab.page.page,
      read: async () => idleStatus({ message: `Read ${++reads[tab.index]}` }),
    }).subscribeStatus({ take: () => undefined }),
  )
  try {
    await until(() => open().length === 1, 'a stream opens')
    await until(() => tabs.every(tab => tab.page.delays().includes(10_000)), 'every tab polls')
    const [hidden, shown] = tabs
    hidden.hide()
    assert.equal(hidden.page.delays().includes(10_000), false, 'the hidden tab leaves no poll waiting')
    assert.equal(shown.page.delays().includes(10_000), true, 'the tab still shown polls on')

    const before = [...reads]
    shown.page.run(10_000)
    await settle()
    assert.equal(reads[shown.index], before[shown.index] + 1, 'and reads at its pace')
    assert.equal(reads[hidden.index], before[hidden.index], 'while the hidden tab reads nothing')

    hidden.show()
    await settle()
    assert.equal(reads[hidden.index], before[hidden.index] + 1, 'shown again, it reads at once')
    assert.equal(hidden.page.delays().includes(10_000), true, 'and polls on')
  } finally {
    stops.forEach(stop => stop())
  }
})

test('a tab in a browser without BroadcastChannel keeps its own stream', () => {
  const { events, opened } = fakeLiveEvents()
  const stop = events.subscribe('status', () => undefined)
  try {
    assert.equal(opened.length, 1, 'the stream opens at once, with no tab to share it with')
    opened[0].open()
    assert.equal(events.connected(), true)
  } finally {
    stop()
  }
})

test('a hidden tab closes its event stream and asks nothing, and showing it resumes the stream and reads the status once', async t => {
  const { page, events, opened, stream } = fakeLiveEvents()
  const reads = statusReads()
  const taken: string[] = []
  t.after(
    createStatusStore({ events, page: page.page, read: reads.read }).subscribeStatus({
      take: polled => void taken.push(polled.message),
    }),
  )
  await settle()
  const first = stream()
  first.open()
  first.send('status', status('Before'), '41')
  await settle()
  assert.equal(reads.count, 1)

  page.hide()
  await settle()
  assert.equal(first.closed, true, 'hiding the tab closes the stream')
  assert.equal(opened.length, 1, 'and opens no other')
  assert.deepEqual(page.delays(), [], 'no poll waits while hidden')
  assert.equal(reads.count, 1, 'nothing is read while hidden')

  page.show()
  await settle()
  assert.equal(opened.length, 2, 'showing the tab opens the stream again at once')
  assert.equal(stream().url, '/api/events?last_event_id=41', 'resuming after the last event it saw')
  assert.equal(reads.count, 2, 'and reads the status once to catch up')
  stream().open()
  assert.deepEqual(page.delays(), [30_000], 'once the stream is back only its watch waits')
  await settle()
  assert.equal(reads.count, 2, 'once the stream is back nothing more is polled')
  assert.deepEqual(taken, ['Read 1', 'Before', 'Read 2'])
})

test('a closing tab gives its stream up, and one coming back from the back-forward cache takes it again', t => {
  const { page, events, opened, stream } = fakeLiveEvents()
  t.after(events.subscribe('status', () => undefined))
  stream().open()
  page.close()
  assert.equal(opened[0].closed, true, 'a closing tab closes its stream')
  assert.equal(events.connected(), true, 'and reads nothing on its way out')
  page.reopen()
  assert.equal(opened.length, 2, 'a tab brought back opens it again at once')
  assert.equal(events.connected(), false, 'and reports it down until it connects, so its readers catch up')
})

test('the stream stays open while any tab is shown, closes once every tab is hidden, and a tab shown again resumes it', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    const second = tabs.find(tab => tab !== first) as (typeof tabs)[number]
    first.stream()?.open()
    await until(() => second.events.connected(), 'the other tab sees the stream connected')
    first.stream()?.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(status('a')), lastEventId: '7' }))

    first.hide()
    await until(() => second.stream() !== undefined, 'the shown tab takes the stream over from the hidden one')
    assert.equal(first.stream(), undefined, 'the hidden tab holds no stream')
    assert.equal(second.stream()?.url, '/api/events?last_event_id=7')
    second.stream()?.open()
    await pause(100)
    assert.equal(open().length, 1, 'one shown tab keeps the stream open')

    second.hide()
    assert.equal(open().length, 0, 'with every tab hidden the stream is closed')
    await pause(200)
    assert.equal(open().length, 0, 'and no hidden tab opens another')

    first.show()
    await until(() => first.stream() !== undefined, 'the tab shown again opens the stream')
    first.stream()?.open()
    second.show()
    await until(() => second.events.connected(), 'a tab shown while another holds the stream shares it')
    await pause(100)
    assert.equal(open().length, 1)
    assert.equal(leader(), first)
  } finally {
    stop()
  }
})

test('a tab opened in the background reads the status once and opens no stream until it is shown', async t => {
  const { page, events, opened, stream } = fakeLiveEvents({ page: fakePage({ hidden: true }) })
  const reads = statusReads()
  t.after(createStatusStore({ events, page: page.page, read: reads.read }).subscribeStatus({ take: () => undefined }))
  await settle()
  assert.equal(reads.count, 1, 'the status is read at once, so the tab is ready when shown')
  assert.equal(opened.length, 0, 'a hidden tab opens no stream')
  assert.deepEqual(page.delays(), [])

  page.show()
  await settle()
  assert.equal(opened.length, 1, 'showing it opens the stream')
  assert.equal(reads.count, 2, 'and reads the status at once')
  stream().open()
  assert.deepEqual(page.delays(), [30_000], 'only the watch on the stream waits')
})

test('a refused stream is asked for again when the tab is shown, while the status is polled meanwhile', async t => {
  const { page, events, opened, stream } = fakeLiveEvents()
  const reads = statusReads()
  t.after(createStatusStore({ events, page: page.page, read: reads.read }).subscribeStatus({ take: () => undefined }))
  await settle()
  stream().fail(true)
  await settle()
  const polled = reads.count
  page.hide()
  await settle()
  assert.deepEqual(page.delays(), [], 'nothing waits while hidden')
  assert.equal(reads.count, polled)

  page.show()
  await settle()
  assert.equal(opened.length, 2, 'the stream is asked for again')
  assert.equal(reads.count, polled + 1, 'and the status read at once')
})

test('a bulk-job update made while the tab was hidden is shown at once when it is shown again', async t => {
  const { page, events, stream } = fakeLiveEvents()
  const answers: Record<string, DownloadJobStatus> = { latest: bulkJob('running-job', 0) }
  const jobs = fakeJobReads(answers)
  const store = createBulkJobStore({ events, statuses: fakeStatusFeed(), page: page.page, read: jobs.read })
  const seen: string[] = []
  t.after(store.watchDownloadJob(job => seen.push(progress(job))))
  await settle()
  stream().open()
  stream().send('download_job', bulkJob('running-job', 1))
  page.hide()
  answers['running-job'] = bulkJob('running-job', 2)
  page.runAll()
  await settle()
  assert.deepEqual(jobs.asked, ['latest'], 'a hidden tab reads nothing')
  assert.deepEqual(page.delays(), [])

  page.show()
  await settle()
  assert.deepEqual(jobs.asked.slice(1), ['running-job'], 'showing it reads the job at once')
  assert.deepEqual(seen, ['running-job:0', 'running-job:1', 'running-job:2'])
  stream().open()
  assert.deepEqual(page.delays(), [30_000], 'and nothing more is polled once the stream is back')
})

test('reading log events swaps the stream for one that asks for them, resuming after the last line taken', () => {
  const { events, opened, stream } = fakeLiveEvents()
  const connections: boolean[] = []
  const stopConnection = events.subscribeConnection(() => connections.push(events.connected()))
  const stopStatus = events.subscribe('status', () => undefined)
  stream().open()
  const lines: string[] = []
  const stopLog = events.subscribe('log', line => lines.push(line.line))
  const stopReset = events.subscribe('log_reset', () => undefined)
  assert.deepEqual(
    opened.map(source => source.url),
    ['/api/events', '/api/events?opt_in=log'],
    'the first log reader swaps the stream once; a log_reset reader needs no swap of its own',
  )
  assert.equal(opened[0].closed, true)
  assert.equal(events.connected(), true, 'swapping the stream to ask for more is not a drop')

  stream().open()
  stream().send('log', { id: 'a.0.7', line: 'Seventh' }, 'a.0.7')
  assert.deepEqual(lines, ['Seventh'])
  const stopOther = events.subscribe('log', () => undefined)
  stopOther()
  assert.equal(opened.length, 2, 'a second log reader shares the stream')

  stopReset()
  stopLog()
  assert.deepEqual(
    opened.map(source => source.url),
    ['/api/events', '/api/events?opt_in=log', '/api/events?last_event_id=a.0.7'],
    'the last log reader leaving swaps the stream for one without them',
  )
  const stopAgain = events.subscribe('log', () => undefined)
  assert.equal(stream().url, '/api/events?opt_in=log&last_event_id=a.0.7', 'a later log reader resumes after it')
  assert.deepEqual(connections, [true])
  stopAgain()
  stopStatus()
  stopConnection()
})

test('a stream swapped for another, or opened again after it failed, names the stream it replaces', t => {
  const { page, events, stream } = fakeLiveEvents()
  t.after(events.subscribe('status', () => undefined))
  stream().openSilently()
  stream().send('heartbeat', { interval_ms: 20_000, stream: 'first' })
  t.after(events.subscribe('log', () => undefined))
  assert.equal(
    stream().url,
    '/api/events?opt_in=log&replaces=first',
    'so the server ends it before counting the new one',
  )

  stream().openSilently()
  stream().send('heartbeat', { interval_ms: 20_000, stream: 'second' })
  stream().fail()
  page.run(1000)
  assert.equal(stream().url, '/api/events?opt_in=log&replaces=second')
})

function fakeServerLog(count: number) {
  const log = {
    lines: Array.from({ length: count }, (_, index) => `line ${index + 1}`),
    epoch: 'e.0',
    reads: 0,
    held: null as Promise<void> | null,
    write(line: string) {
      log.lines.push(line)
      const id = `${log.epoch}.${log.lines.length}`
      return { id, line }
    },
    async read(limit = 500) {
      log.reads++
      const lines = log.lines.slice(-limit)
      const answer = { lines, total: lines.length, last_id: `${log.epoch}.${log.lines.length}` }
      await log.held
      return answer
    },
  }
  return log
}

test('the log poll reads at once, every three seconds while the stream is down, and nothing once stopped', async () => {
  const { page, events } = fakeLiveEvents()
  const server = fakeServerLog(1)
  const shown: string[][] = []
  const poll = logPoll(
    2,
    { lines: lines => shown.push(lines), failed: () => {} },
    { events, page: page.page, read: server.read },
  )
  try {
    await settle()
    assert.equal(server.reads, 1, 'The log is read as soon as polling starts')
    assert.deepEqual(page.delays(), [3000, 30_000], 'and again in three seconds, while the stream is watched')

    server.write('line 2')
    server.write('line 3')
    page.run(3000)
    await settle()
    assert.deepEqual(shown, [['line 1'], ['line 2', 'line 3']], 'each read shows the newest lines asked for')
    assert.deepEqual(page.delays(), [3000, 30_000], 'and polling goes on at its pace')

    poll.stop()
    assert.deepEqual(page.delays(), [], 'A stopped poll leaves nothing waiting')
    assert.equal(server.reads, 2)
  } finally {
    poll.stop()
  }
})

test('while the stream is connected the Log page polls nothing and appends each line, and polls once it drops', async () => {
  const server = fakeServerLog(2)
  const { page, events, stream } = fakeLiveEvents()
  const shown: string[][] = []
  const streaming: boolean[] = []
  const poll = logPoll(
    3,
    { lines: lines => shown.push(lines), failed: () => {}, streaming: live => streaming.push(live) },
    { events, page: page.page, read: server.read },
  )
  try {
    await settle()
    assert.equal(server.reads, 1, 'the log is read at once, before the stream connects')
    assert.equal(stream().url, '/api/events?opt_in=log', 'the Log page asks the stream for log lines')
    assert.deepEqual(page.delays(), [3000, 30_000])

    stream().open()
    assert.deepEqual(page.delays(), [30_000], 'a connected stream leaves no log poll waiting, only its watch')
    stream().send('log_reset', { id: 'e.0.2' }, 'e.0.2')
    await settle()
    assert.equal(server.reads, 1, 'a reset naming the line the page holds reads nothing')
    for (const line of ['line 3', 'line 4']) {
      const event = server.write(line)
      stream().send('log', event, event.id)
    }
    stream().send('log', { id: 'e.0.4', line: 'line 4' }, 'e.0.4')
    poll.restart()
    await settle()
    assert.equal(server.reads, 1, 'nothing is read while the stream is connected')
    assert.deepEqual(page.delays(), [30_000], 'and no poll waits')
    assert.deepEqual(shown, [
      ['line 1', 'line 2'],
      ['line 1', 'line 2', 'line 3'],
      ['line 2', 'line 3', 'line 4'],
    ])
    assert.deepEqual(streaming, [false, true])

    stream().fail()
    await settle()
    assert.equal(server.reads, 2, 'a dropped stream reads the log at once')
    assert.deepEqual(page.delays(), [1000, 3000], 'and polls on while the stream waits to be opened again')
    assert.deepEqual(streaming, [false, true, false])
  } finally {
    poll.stop()
  }
})

test('a reset for lines the page lacks, a gap or another epoch reads the log once, losing and doubling no line', async () => {
  const server = fakeServerLog(3)
  const { page, events, stream } = fakeLiveEvents()
  const shown: string[][] = []
  const stopStatus = events.subscribe('status', () => undefined)
  stream().open()
  const poll = logPoll(
    3,
    { lines: lines => shown.push(lines), failed: () => {} },
    { events, page: page.page, read: server.read },
  )
  try {
    await settle()
    assert.equal(server.reads, 1, 'the log is read at once, also on a connected stream')
    for (const line of ['line 4', 'line 5']) server.write(line)
    let release = () => undefined as void
    server.held = new Promise<void>(resolve => (release = resolve))
    stream().open()
    stream().send('log_reset', { id: 'e.0.5' }, 'e.0.5')
    await settle()
    assert.equal(server.reads, 2, 'a reset for lines the page lacks reads the log')
    stream().send('log', { id: 'e.0.5', line: 'line 5' }, 'e.0.5')
    const sixth = server.write('line 6')
    stream().send('log', sixth, sixth.id)
    server.held = null
    release()
    await settle()
    await settle()
    assert.deepEqual(shown, [
      ['line 1', 'line 2', 'line 3'],
      ['line 3', 'line 4', 'line 5'],
      ['line 4', 'line 5', 'line 6'],
    ])

    server.write('line 7')
    const eighth = server.write('line 8')
    stream().send('log', eighth, eighth.id)
    await settle()
    await settle()
    assert.equal(server.reads, 3, 'a gap reads the log')
    assert.deepEqual(shown.at(-1), ['line 6', 'line 7', 'line 8'])

    server.epoch = 'e.1'
    server.lines = ['restarted']
    stream().send('log', { id: 'e.1.1', line: 'restarted' }, 'e.1.1')
    await settle()
    await settle()
    assert.equal(server.reads, 4, 'a line of another epoch reads the log')
    assert.deepEqual(shown.at(-1), ['restarted'])
  } finally {
    poll.stop()
    stopStatus()
  }
})

test('a Log page shown again reads the log once and resumes the stream after its last line, showing no line twice', async () => {
  const server = fakeServerLog(2)
  const { page, events, opened, stream } = fakeLiveEvents()
  const shown: string[][] = []
  const poll = logPoll(
    5,
    { lines: lines => shown.push(lines), failed: () => {} },
    { events, page: page.page, read: server.read },
  )
  try {
    await settle()
    stream().open()
    const third = server.write('line 3')
    stream().send('log', third, third.id)
    page.hide()
    await settle()
    for (const line of ['line 4', 'line 5']) server.write(line)
    page.runAll()
    await settle()
    assert.equal(server.reads, 1, 'a hidden tab reads nothing')

    page.show()
    await settle()
    assert.equal(server.reads, 2, 'showing it reads the log once')
    assert.equal(stream().url, '/api/events?opt_in=log&last_event_id=e.0.3', 'and resumes after the last line taken')
    assert.equal(opened.length, 2)
    stream().open()
    for (const line of ['line 4', 'line 5'])
      stream().send('log', { id: `e.0.${line.at(-1)}`, line }, `e.0.${line.at(-1)}`)
    const sixth = server.write('line 6')
    stream().send('log', sixth, sixth.id)
    await settle()
    assert.equal(server.reads, 2, 'replayed lines the read already had need no other read')
    assert.deepEqual(shown, [
      ['line 1', 'line 2'],
      ['line 1', 'line 2', 'line 3'],
      ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'],
      ['line 2', 'line 3', 'line 4', 'line 5', 'line 6'],
    ])
  } finally {
    poll.stop()
  }
})

test('a Log page opened while another window shows the log is given the log, also when nothing new is logged', async () => {
  const { tabs, open, leader } = fakeTabs(2, ['log'])
  const { stop } = followStatus(tabs)
  const server = fakeServerLog(3)
  const shown: string[][][] = tabs.map(() => [])
  const showLog = (index: number) =>
    logPoll(
      500,
      { lines: lines => shown[index].push(lines), failed: () => {} },
      { events: tabs[index].events, page: tabs[index].page.page, read: server.read },
    )
  const polls: ReturnType<typeof logPoll>[] = []
  try {
    await until(() => open().length === 1, 'a stream opens')
    leader().stream()?.open()
    await until(() => tabs.every(tab => tab.events.connected()), 'every tab sees the stream connected')
    const first = leader().index
    polls.push(showLog(first))
    const asking = leader().stream()!
    asking.open()
    asking.send('log_reset', { id: 'e.0.3' }, 'e.0.3')
    await until(() => shown[first].length > 0, 'the first window shows the log')

    polls.push(showLog(1 - first))
    await until(() => shown[1 - first].length > 0, 'the second window shows the log')
    assert.deepEqual(shown[1 - first], [['line 1', 'line 2', 'line 3']])
    assert.equal(leader().stream(), asking, 'the shared stream already asks for log lines, so it is not swapped')
  } finally {
    polls.forEach(poll => poll.stop())
    stop()
  }
})

test('a log read that fails as the stream drops is made up for once it is back or on Retry, also when nothing is logged', async t => {
  const server = fakeServerLog(1)
  const { page, events, stream } = fakeLiveEvents()
  t.after(events.subscribe('status', () => undefined))
  let reachable = true
  let error = ''
  const showLog = () =>
    logPoll(
      5,
      { lines: () => (error = ''), failed: failure => (error = String(failure)) },
      {
        events,
        page: page.page,
        read: async limit => {
          if (!reachable) throw new Error('offline')
          return server.read(limit)
        },
      },
    )
  const first = showLog()
  await settle()
  stream().open()
  const dropAndReopen = async () => {
    reachable = false
    stream().fail()
    await settle()
    assert.equal(error, 'Error: offline')
    reachable = true
    page.run(1000)
    stream().open()
    stream().heartbeat()
  }
  await dropAndReopen()
  page.run(3000)
  await settle()
  assert.equal(error, '', 'the failed read is tried again although the stream is back')

  await dropAndReopen()
  first.stop()
  const retried = showLog()
  t.after(retried.stop)
  stream().open()
  await settle()
  assert.equal(error, '', 'Retry reads at once')
})
