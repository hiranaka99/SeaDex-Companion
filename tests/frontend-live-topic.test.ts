// The rule every live topic follows (`followLiveTopic`): read at start, poll only while the event stream is down,
// read nothing while the page is hidden, and drop what an event outdates. The stream and the page are stand-ins the
// test connects, drops, hides and shows; every read waits until the test answers it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { LiveEventData, LiveEventName, Status } from '../shared/contracts.js'
import type { LiveEvents } from '../frontend/src/live-events.js'
import { followLiveTopic, type LiveEventOf, type LiveTopicSource } from '../frontend/src/live-topic.js'
import type { PageEnvironment } from '../frontend/src/page-environment.js'

/** A stand-in event stream the test connects, drops and sends events on. */
function fakeEvents(connected = false) {
  const readers = new Map<string, Set<(data: unknown) => void>>()
  const watchers = new Set<() => void>()
  let up = connected
  const events: LiveEvents = {
    subscribe(name, listener) {
      const set = readers.get(name) ?? new Set()
      readers.set(name, set)
      set.add(listener as (data: unknown) => void)
      return () => void set.delete(listener as (data: unknown) => void)
    },
    subscribeConnection(listener) {
      watchers.add(listener)
      return () => void watchers.delete(listener)
    },
    connected: () => up,
  }
  const flip = (connected: boolean) => {
    up = connected
    for (const watcher of [...watchers]) watcher()
  }
  return {
    events,
    connect: () => flip(true),
    drop: () => flip(false),
    send<N extends LiveEventName>(name: N, data: LiveEventData[N]) {
      for (const reader of [...(readers.get(name) ?? [])]) reader(data)
    },
    /** How many readers and connection watchers are still subscribed. */
    listening: () => watchers.size + [...readers.values()].reduce((count, set) => count + set.size, 0),
  }
}

/** A stand-in page: its timers run only when the test says so, and the test hides and shows it. */
function fakePage() {
  const timers = new Map<number, { run: () => void; delay: number }>()
  const watchers = new Set<() => void>()
  let next = 0
  let hidden = false
  const page: PageEnvironment = {
    setTimeout(run, delay) {
      timers.set(++next, { run, delay })
      return next
    },
    clearTimeout: timer => void timers.delete(timer as number),
    hidden: () => hidden,
    onVisibilityChange(listener) {
      watchers.add(listener)
      return () => void watchers.delete(listener)
    },
  }
  const flip = (to: boolean) => {
    hidden = to
    for (const watcher of [...watchers]) watcher()
  }
  return {
    page,
    /** The delays of the timers waiting now. */
    delays: () => [...timers.values()].map(timer => timer.delay),
    /** Runs every timer waiting now. */
    runAll() {
      const due = [...timers.values()]
      timers.clear()
      for (const timer of due) timer.run()
    },
    hide: () => flip(true),
    show: () => flip(false),
    listening: () => watchers.size,
  }
}

/** Reads the test answers one by one: `answer` and `fail` settle the oldest read still waiting. */
function fakeReads<T>() {
  const waiting: { resolve: (value: T) => void; reject: (error: unknown) => void }[] = []
  let asked = 0
  return {
    read: () => {
      asked++
      return new Promise<T>((resolve, reject) => waiting.push({ resolve, reject }))
    },
    asked: () => asked,
    waiting: () => waiting.length,
    async answer(value: T) {
      waiting.shift()!.resolve(value)
      await settle()
    },
    async fail(error: unknown = new Error('offline')) {
      waiting.shift()!.reject(error)
      await settle()
    },
  }
}

const status = (message: string): Status => ({
  results_revision: 'r1',
  running: false,
  progress: 0,
  total: 0,
  message,
  error: null,
  cancelled: false,
  trigger: null,
  source_errors: {},
  last_run: null,
  next_check: null,
  webhook_scan: { queued: false, due_at: null, sources: [] },
})

/** A status topic that records what it takes; each read answer asks for the next poll after `pace`. */
function statusTopic(reads: ReturnType<typeof fakeReads<string>>, pace: number | null = 10_000) {
  const taken: string[] = []
  const failures: unknown[] = []
  const topic: LiveTopicSource<string, 'status'> = {
    events: ['status'],
    read: reads.read,
    takeRead: answer => {
      taken.push(`read:${answer}`)
      return pace
    },
    takeEvent: event => void taken.push(`event:${event.data.message}`),
    failed: error => {
      failures.push(error)
      return 3000
    },
  }
  return { topic, taken, failures }
}

test('a follower reads at once, polls at the pace each answer names, and stops polling on a null pace', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  let pace: number | null = 10_000
  const { topic, taken } = statusTopic(reads)
  topic.takeRead = answer => {
    taken.push(`read:${answer}`)
    return pace
  }
  const follower = followLiveTopic(topic, stream.events, page.page)
  assert.equal(reads.asked(), 1, 'the first read goes out as following starts')
  await reads.answer('one')
  assert.deepEqual(page.delays(), [10_000])

  pace = null
  page.runAll()
  await reads.answer('two')
  assert.deepEqual(taken, ['read:one', 'read:two'])
  assert.deepEqual(page.delays(), [], 'a null pace stops polling')
  follower.stop()
})

test('on a connected stream a follower reads once to start, takes each event, and polls nothing', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  assert.equal(reads.asked(), 1, 'the stream sent its opening before this follower listened, so it reads its own')
  await reads.answer('start')
  assert.deepEqual(page.delays(), [], 'and leaves no poll waiting')

  stream.send('status', status('live'))
  assert.deepEqual(taken, ['read:start', 'event:live'])
  assert.equal(reads.asked(), 1)
  follower.stop()
})

test('an opt-in topic reads nothing to start on a connected stream, which sends its own opening', async () => {
  const page = fakePage()
  const topic = (reads: ReturnType<typeof fakeReads<string>>): LiveTopicSource<string, 'log' | 'log_reset'> => ({
    events: ['log', 'log_reset'],
    read: reads.read,
    takeRead: () => 3000,
    takeEvent: () => undefined,
    failed: () => 3000,
  })
  const connectedReads = fakeReads<string>()
  const connected = followLiveTopic(topic(connectedReads), fakeEvents(true).events, page.page)
  assert.equal(connectedReads.asked(), 0)
  connected.stop()

  const downReads = fakeReads<string>()
  const down = followLiveTopic(topic(downReads), fakeEvents().events, page.page)
  assert.equal(downReads.asked(), 1, 'with the stream down it is read at once, as any topic is')
  down.stop()
})

test('a connecting stream ends polling, and one that drops is read at once and polled on', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic } = statusTopic(reads)
  const told: boolean[] = []
  topic.connection = connected => void told.push(connected)
  const follower = followLiveTopic(topic, stream.events, page.page)
  await reads.answer('one')
  assert.deepEqual(page.delays(), [10_000])

  stream.connect()
  assert.deepEqual(page.delays(), [], 'a connected stream leaves no poll waiting')
  stream.drop()
  assert.equal(reads.asked(), 2, 'a dropped stream reads at once')
  await reads.answer('two')
  assert.deepEqual(page.delays(), [10_000], 'and polls on at its pace')
  assert.deepEqual(told, [false, true, false], 'the topic is told the connection at start and at each change')
  follower.stop()
})

test('a read on its way when the stream connects is still taken, and nothing is polled after it', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  stream.connect()
  await reads.answer('asked before the stream connected')
  assert.deepEqual(taken, ['read:asked before the stream connected'])
  assert.deepEqual(page.delays(), [])
  follower.stop()
})

test('a stream that drops while a read is on its way reads again once that read is answered', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  stream.drop()
  assert.equal(reads.asked(), 1, 'no second read goes out beside the one on its way')
  await reads.answer('start')
  assert.equal(reads.asked(), 2)
  await reads.answer('after drop')
  assert.deepEqual(taken, ['read:start', 'read:after drop'])
  assert.deepEqual(page.delays(), [10_000])
  follower.stop()
})

test('a hidden page waits for nothing and reads nothing, and showing it reads at once', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  await reads.answer('one')
  page.hide()
  assert.deepEqual(page.delays(), [], 'hiding the page clears the waiting timer')
  assert.equal(reads.asked(), 1)

  page.show()
  assert.equal(reads.asked(), 2, 'showing the page reads at once')
  await reads.answer('two')
  assert.deepEqual(page.delays(), [10_000], 'and polling goes on at its pace')
  follower.stop()
})

test('a page shown again while a poll read is on its way reads again as soon as it is answered', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  page.hide()
  page.show()
  await reads.answer('asked before it was shown')
  assert.deepEqual(page.delays(), [0])

  page.runAll()
  page.hide()
  await reads.answer('answered while hidden')
  assert.deepEqual(page.delays(), [], 'a read answered while the page is hidden leaves no timer waiting')
  page.show()
  assert.equal(reads.asked(), 3, 'and showing the page reads at once')
  follower.stop()
})

test('a stream reported down as the page is shown is read once, not again as a read asked while hidden', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  // The event client hears the page shown first, and reports the stream down so every reader catches up.
  const stopWatching = page.page.onVisibilityChange(() => {
    if (!page.page.hidden()) stream.drop()
  })
  const reads = fakeReads<string>()
  const { topic } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  await reads.answer('start')
  page.hide()
  page.show()
  assert.equal(reads.asked(), 2)
  await reads.answer('caught up')
  assert.deepEqual(page.delays(), [10_000], 'the read the drop asked for was asked with the page shown')
  follower.stop()
  stopWatching()
})

test('a failed read is tried again after the wait the topic names, and a null wait stops it', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, failures } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  await reads.fail()
  assert.equal(failures.length, 1)
  assert.deepEqual(page.delays(), [3000])

  topic.failed = () => null
  page.runAll()
  await reads.fail()
  assert.deepEqual(page.delays(), [], 'a failure the topic gives up on is not tried again')
  follower.stop()
})

test('on a connected stream a failed read is tried again while the page is shown, until the stream drops', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  await reads.fail()
  assert.deepEqual(page.delays(), [3000], 'the start read is tried again')
  page.hide()
  assert.deepEqual(page.delays(), [], 'not while the page is hidden')
  page.show()
  assert.equal(reads.asked(), 2, 'and at once when it is shown')
  await reads.fail()

  stream.drop()
  assert.equal(reads.asked(), 3, 'a dropped stream polls instead, starting at once')
  await reads.answer('polled')
  assert.deepEqual(page.delays(), [10_000])
  assert.deepEqual(taken, ['read:polled'])
  follower.stop()
})

test('a whole-state event outdates a read asked before it, and is the answer a failed read was due again for', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  stream.send('status', status('newer'))
  await reads.answer('asked before the event')
  assert.deepEqual(taken, ['event:newer'])

  follower.readNow()
  await reads.fail()
  assert.deepEqual(page.delays(), [3000])
  stream.send('status', status('fresh'))
  assert.deepEqual(page.delays(), [], 'the event brings what the read was to be tried again for')
  follower.stop()
})

test('an ordered topic is handed every read answer, decides itself which is newer, and still retries', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic({ ...topic, ordered: true }, stream.events, page.page)
  stream.send('status', status('event'))
  await reads.answer('read')
  assert.deepEqual(taken, ['event:event', 'read:read'])

  follower.readNow()
  await reads.fail()
  stream.send('status', status('another'))
  assert.deepEqual(page.delays(), [3000], 'an event does not answer for the read an ordered topic asked for')
  follower.stop()
})

test('whole-state events are taken one at a time, and only the latest of those that arrive meanwhile', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const taken: string[] = []
  let release: () => void = () => undefined
  const follower = followLiveTopic<string, 'status'>(
    {
      events: ['status'],
      read: reads.read,
      takeRead: () => null,
      takeEvent: async ({ data }) => {
        taken.push(data.message)
        if (data.message === 'first') await new Promise<void>(resolve => (release = resolve))
      },
      failed: () => null,
    },
    stream.events,
    page.page,
  )
  await reads.answer('start')
  stream.send('status', status('first'))
  stream.send('status', status('second'))
  stream.send('status', status('third'))
  assert.deepEqual(taken, ['first'])
  release()
  await settle()
  assert.deepEqual(taken, ['first', 'third'])
  follower.stop()
})

/** A log topic: each read answers the lines so far, and each streamed line is held while a read is due. */
function logTopic(reads: ReturnType<typeof fakeReads<string[]>>) {
  const taken: string[] = []
  const topic: LiveTopicSource<string[], 'log' | 'log_reset'> = {
    events: ['log', 'log_reset'],
    read: reads.read,
    takeRead: lines => {
      taken.push(`read:${lines.join(',')}`)
      return 3000
    },
    takeEvent: (event: LiveEventOf<'log' | 'log_reset'>) =>
      void taken.push(event.name === 'log' ? `line:${event.data.line}` : `reset:${event.data.id}`),
    failed: () => 3000,
  }
  return { topic, taken }
}

const line = (id: string, text: string) => ({ id, line: text })

test('events that add to a read wait while it is on its way or due again, and follow it in order', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string[]>()
  const { topic, taken } = logTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  stream.send('log_reset', { id: 'e.2' })
  follower.readNow()
  stream.send('log', line('e.3', 'c'))
  stream.send('log', line('e.4', 'd'))
  assert.deepEqual(taken, ['reset:e.2'])
  await reads.answer(['a', 'b'])
  assert.deepEqual(taken, ['reset:e.2', 'read:a,b', 'line:c', 'line:d'])

  follower.readNow()
  await reads.fail()
  stream.send('log', line('e.5', 'e'))
  assert.deepEqual(taken.slice(4), [], 'a line waits for a failed read due again')
  page.runAll()
  await reads.answer(['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(taken.slice(4), ['read:a,b,c,d,e', 'line:e'])
  follower.stop()
})

test('an event that asks for a read holds back the events after it until that read has answered', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string[]>()
  const { topic, taken } = logTopic(reads)
  const follower = followLiveTopic(
    {
      ...topic,
      takeEvent: event => {
        void topic.takeEvent(event)
        if (event.name === 'log_reset') follower.readNow()
      },
    },
    stream.events,
    page.page,
  )
  follower.readNow()
  stream.send('log_reset', { id: 'e.9' })
  stream.send('log', line('e.10', 'j'))
  await reads.answer(['old'])
  assert.deepEqual(taken, ['read:old', 'reset:e.9'], 'the reset asks for a read, and the line after it waits')
  await reads.answer(['old', 'new'])
  assert.deepEqual(taken, ['read:old', 'reset:e.9', 'read:old,new', 'line:j'])
  follower.stop()
})

test('a read asked for while one is on its way follows it once, however often it is asked', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  follower.readNow()
  follower.readNow()
  follower.readNow()
  assert.equal(reads.asked(), 1, 'the read on its way is not dropped')
  await reads.answer('one')
  assert.equal(reads.asked(), 2)
  await reads.answer('two')
  assert.deepEqual(taken, ['read:one', 'read:two'])
  assert.equal(reads.asked(), 2)
  follower.stop()
})

test('a read asked for while one is on its way is skipped when it is no longer needed once that one answers', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  let needed = true
  follower.readNow(() => needed)
  needed = false
  await reads.answer('one')
  assert.equal(reads.asked(), 1)
  assert.deepEqual(page.delays(), [10_000], 'polling goes on at its pace')

  page.runAll()
  follower.readNow(() => false)
  follower.readNow(() => true)
  await reads.answer('two')
  assert.equal(reads.asked(), 3, 'one ask still needed is enough')
  follower.stop()
})

test('a read asked for reads at once, even while the page is hidden, and puts the next poll back at its pace', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  await reads.answer('one')
  page.hide()
  follower.readNow()
  assert.equal(reads.asked(), 2)
  page.show()
  await reads.answer('two')
  assert.deepEqual(page.delays(), [0], 'shown while that read was on its way, so the next read follows at once')
  page.runAll()
  await reads.answer('three')
  assert.deepEqual(page.delays(), [10_000])
  follower.stop()
})

test('a restart drops the read on its way and, while the stream is down, reads at once', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  follower.restart()
  assert.equal(reads.asked(), 2)
  await reads.answer('the old question')
  await reads.answer('the new question')
  assert.deepEqual(taken, ['read:the new question'])
  assert.deepEqual(page.delays(), [10_000])

  stream.connect()
  follower.restart()
  assert.equal(reads.asked(), 2, 'a connected stream brings the answer: a restart reads nothing')
  follower.stop()
})

test('on a connected stream a restart reads at once when a read is still owed, on its way or due again', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  await reads.fail()
  assert.deepEqual(page.delays(), [3000])
  follower.restart()
  assert.equal(reads.asked(), 2, 'a failed read due again is read at once, not left to an event that may never come')
  assert.deepEqual(page.delays(), [])

  follower.restart()
  assert.equal(reads.asked(), 3, 'so is a read on its way')
  await reads.answer('dropped')
  await reads.answer('the new question')
  assert.deepEqual(taken, ['read:the new question'])
  assert.deepEqual(page.delays(), [], 'and nothing is polled after it')
  follower.stop()
})

test('on a connected stream a failed read is tried again when the read asked for meanwhile is no longer needed', async () => {
  const stream = fakeEvents(true)
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  let needed = true
  follower.readNow(() => needed)
  needed = false
  await reads.fail()
  assert.equal(reads.asked(), 1)
  assert.deepEqual(page.delays(), [3000], 'the failed read is still owed')

  page.runAll()
  follower.readNow(() => true)
  await reads.fail()
  assert.equal(reads.asked(), 3, 'a read still needed follows at once')
  follower.stop()
})

test('a stopped follower reads, waits for and takes nothing, and leaves nothing listening', async () => {
  const stream = fakeEvents()
  const page = fakePage()
  const reads = fakeReads<string>()
  const { topic, taken } = statusTopic(reads)
  const follower = followLiveTopic(topic, stream.events, page.page)
  follower.stop()
  await reads.answer('late')
  stream.send('status', status('late'))
  follower.readNow()
  follower.restart()
  assert.deepEqual(taken, [])
  assert.equal(reads.asked(), 1)
  assert.deepEqual(page.delays(), [])
  assert.equal(stream.listening(), 0)
  assert.equal(page.listening(), 0)
})
