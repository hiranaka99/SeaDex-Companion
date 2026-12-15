import { LIVE_HEARTBEAT_MS, type LiveEventData, type LiveEventName } from '../../shared/contracts.js'
import { listeners } from './listeners.js'
import { browserPage, whenShownAfter, type PageEnvironment } from './page-environment.js'

const LIVE_EVENT_NAMES: LiveEventName[] = ['status', 'download_job', 'downloads', 'log', 'log_reset']

export const LIVE_OPT_IN_EVENTS: readonly LiveEventName[] = ['log']

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: Event) => void): void
  close(): void
}

export interface LiveChannel {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent) => void) | null
  close(): void
}

const CHANNEL_NAME = 'seadex-live-events'
const ELECTION_MS = 150
const BEACON_MS = 1_000
const LEADER_TIMEOUT_MS = 3_000
const SILENCE_ALLOWED = 1.5
const FIRST_REOPEN_MS = 1_000
const LONGEST_REOPEN_MS = 60_000

export interface LiveEvents {
  subscribe<N extends LiveEventName>(name: N, listener: (data: LiveEventData[N]) => void): () => void
  subscribeConnection(listener: () => void): () => void
  connected(): boolean
}

export interface LiveEventsOptions {
  channel?: () => LiveChannel | null
  page?: PageEnvironment
  optIns?: readonly LiveEventName[]
  electionMs?: number
  beaconMs?: number
  leaderTimeoutMs?: number
}

type LiveMessage =
  | { type: 'claim'; from: string }
  | { type: 'leader'; from: string; connected: boolean }
  | { type: 'event'; from: string; name: string; data: string; lastEventId: string }
  | { type: 'resign'; from: string; lastEventId: string }
  | { type: 'interests'; from: string; names: string[] }
  | { type: 'leave'; from: string }

const openEventSource = (url: string): EventSourceLike | null =>
  typeof EventSource === 'undefined' ? null : new EventSource(url)

const openChannel = (): LiveChannel | null =>
  typeof BroadcastChannel === 'undefined' || typeof EventSource === 'undefined'
    ? null
    : new BroadcastChannel(CHANNEL_NAME)

export function eventStreamUrl(optIns: readonly string[], lastEventId: string, replaces = ''): string {
  const query = new URLSearchParams()
  if (optIns.length) query.set('opt_in', [...optIns].sort().join(','))
  if (lastEventId) query.set('last_event_id', lastEventId)
  if (replaces) query.set('replaces', replaces)
  const text = query.toString()
  return text ? `/api/events?${text}` : '/api/events'
}

export function createLiveEvents(
  open: (url: string) => EventSourceLike | null = openEventSource,
  {
    channel: openShared = openChannel,
    page = browserPage,
    optIns = LIVE_OPT_IN_EVENTS,
    electionMs = ELECTION_MS,
    beaconMs = BEACON_MS,
    leaderTimeoutMs = LEADER_TIMEOUT_MS,
  }: LiveEventsOptions = {},
): LiveEvents {
  const readers = new Map<string, Set<(data: never) => void>>()
  const connection = listeners()
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  const streamNames = [...new Set<string>([...LIVE_EVENT_NAMES, ...optIns])]
  let role: 'idle' | 'solo' | 'electing' | 'leader' | 'follower' = 'idle'
  let shared: LiveChannel | null = null
  let stream: EventSourceLike | null = null
  let streamOptIns = ''
  let connected = false
  let paused = false
  let subscribed = 0
  let lastEventId = ''
  let streamId = ''
  let leaderId: string | null = null
  let heardAt = 0
  let heartbeatMs = LIVE_HEARTBEAT_MS
  let failures = 0
  let watchdog: unknown
  let reopen: (() => void) | undefined
  let election: unknown
  let ticking: unknown
  let stopWatchingPage: (() => void) | undefined
  const interests = new Map<string, string[]>()

  const post = (message: LiveMessage) => {
    try {
      shared?.postMessage(message)
    } catch {
      /* a channel closed under the tab sends nothing; the other tabs time it out */
    }
  }
  const setConnected = (value: boolean) => {
    if (connected === value) return
    connected = value
    if (role === 'leader') post({ type: 'leader', from: id, connected })
    connection.notify()
  }
  const deliver = (name: string, text: string) => {
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      return
    }
    for (const reader of [...(readers.get(name) ?? [])]) (reader as (data: unknown) => void)(data)
  }
  const ownNames = () => [...readers].filter(([, named]) => named.size).map(([name]) => name)
  const wantedOptIns = () => {
    const wanted = new Set([...ownNames(), ...[...interests.values()].flat()])
    return optIns.filter(name => wanted.has(name))
  }

  const watch = () => {
    stopWatching()
    watchdog = page.setTimeout(fail, heartbeatMs * SILENCE_ALLOWED)
  }
  const delivered = (opened: EventSourceLike) => {
    if (stream !== opened) return false
    watch()
    setConnected(true)
    return true
  }
  const openStream = () => {
    closeStream()
    const asked = wantedOptIns()
    const opened = open(eventStreamUrl(asked, lastEventId, streamId))
    if (!opened) return
    stream = opened
    streamOptIns = asked.join(',')
    watch()
    opened.addEventListener('error', () => {
      if (stream === opened) fail()
    })
    opened.addEventListener('heartbeat', event => {
      if (stream !== opened) return
      if (connected) failures = 0
      try {
        const beat = JSON.parse(String((event as MessageEvent).data)) as { interval_ms?: unknown; stream?: unknown }
        if (typeof beat.interval_ms === 'number' && beat.interval_ms > 0) heartbeatMs = beat.interval_ms
        if (typeof beat.stream === 'string') streamId = beat.stream
      } catch {
        /* the interval named last still holds */
      }
      delivered(opened)
    })
    for (const name of streamNames)
      opened.addEventListener(name, event => {
        if (!delivered(opened)) return
        const message = event as MessageEvent
        if (message.lastEventId) lastEventId = message.lastEventId
        const data = String(message.data)
        if (role === 'leader') post({ type: 'event', from: id, name, data, lastEventId })
        deliver(name, data)
      })
  }
  function stopWatching() {
    if (watchdog !== undefined) page.clearTimeout(watchdog)
    watchdog = undefined
  }
  function closeStream() {
    stopWatching()
    reopen?.()
    reopen = undefined
    stream?.close()
    stream = null
  }
  function fail() {
    closeStream()
    setConnected(false)
    const pause = Math.min(FIRST_REOPEN_MS * 2 ** failures, LONGEST_REOPEN_MS)
    failures++
    reopen = whenShownAfter(
      pause,
      () => {
        reopen = undefined
        if (role === 'leader' || role === 'solo') openStream()
      },
      page,
    )
  }
  const askForWanted = () => {
    if ((role === 'leader' || role === 'solo') && stream && wantedOptIns().join(',') !== streamOptIns) openStream()
  }
  const tellInterests = () => {
    if (role === 'follower' && leaderId) post({ type: 'interests', from: id, names: ownNames() })
  }

  function stopElection() {
    if (election !== undefined) page.clearTimeout(election)
    election = undefined
  }
  const lead = () => {
    election = undefined
    role = 'leader'
    leaderId = id
    failures = 0
    interests.clear()
    post({ type: 'leader', from: id, connected })
    openStream()
  }
  const elect = () => {
    closeStream()
    role = 'electing'
    leaderId = null
    setConnected(false)
    post({ type: 'claim', from: id })
    stopElection()
    election = page.setTimeout(lead, electionMs)
  }
  const follow = (leader: string | null, streamConnected = false) => {
    stopElection()
    closeStream()
    role = 'follower'
    leaderId = leader
    heardAt = page.now()
    setConnected(streamConnected)
    tellInterests()
  }
  const tick = () => {
    if (role === 'leader') post({ type: 'leader', from: id, connected })
    else if (role === 'follower' && page.now() - heardAt > leaderTimeoutMs) elect()
  }
  const receive = (message: LiveMessage) => {
    switch (message.type) {
      case 'claim':
        if (role === 'leader') post({ type: 'leader', from: id, connected })
        else if (role === 'electing' && message.from < id) follow(null)
        return
      case 'leader':
        if (role === 'leader') {
          // Two leaders found each other: the later id gives way.
          if (message.from < id) follow(message.from, message.connected)
          else post({ type: 'leader', from: id, connected })
        } else if (role === 'electing') follow(message.from, message.connected)
        else if (role === 'follower') {
          if (message.from === leaderId) {
            heardAt = page.now()
            setConnected(message.connected)
          } else if (leaderId === null || message.from < leaderId) follow(message.from, message.connected)
        }
        return
      case 'event':
        if (role !== 'follower' || message.from !== leaderId) return
        heardAt = page.now()
        if (message.lastEventId) lastEventId = message.lastEventId
        deliver(message.name, message.data)
        return
      case 'resign':
        if (role !== 'follower' || message.from !== leaderId) return
        if (message.lastEventId) lastEventId = message.lastEventId
        elect()
        return
      case 'interests':
        if (role !== 'leader') return
        interests.set(message.from, message.names)
        askForWanted()
        return
      case 'leave':
        if (role !== 'leader') return
        interests.delete(message.from)
        askForWanted()
    }
  }

  const join = () => {
    shared = openShared()
    if (!shared) {
      role = 'solo'
      openStream()
      return
    }
    shared.onmessage = event => receive(event.data as LiveMessage)
    ticking = page.setInterval(tick, beaconMs)
    elect()
  }
  const leave = (pausing = false) => {
    if (role === 'leader') post({ type: 'resign', from: id, lastEventId })
    else if (role === 'follower') post({ type: 'leave', from: id })
    stopElection()
    if (ticking !== undefined) page.clearInterval(ticking)
    ticking = undefined
    closeStream()
    if (shared) {
      shared.onmessage = null
      shared.close()
      shared = null
    }
    interests.clear()
    leaderId = null
    role = 'idle'
    failures = 0
    if (pausing && connected) paused = true
    else setConnected(false)
  }
  const pageHidden = () => {
    if (role !== 'idle') leave(true)
  }
  const pageShown = () => {
    if (!subscribed || role !== 'idle' || page.hidden()) return
    if (paused) {
      paused = false
      setConnected(false)
    }
    join()
  }
  const visibilityChanged = () => (page.hidden() ? pageHidden() : pageShown())

  return {
    subscribe(name, listener) {
      let named = readers.get(name)
      if (!named) readers.set(name, (named = new Set()))
      const added = !named.size
      named.add(listener)
      if (subscribed++ === 0) {
        const stops = [
          page.onPageHide(pageHidden),
          page.onPageShow(pageShown),
          page.onVisibilityChange(visibilityChanged),
        ]
        stopWatchingPage = () => stops.forEach(stop => stop())
        if (!page.hidden()) join()
      } else if (added) {
        tellInterests()
        askForWanted()
      }
      let subscribing = true
      return () => {
        if (!subscribing) return
        subscribing = false
        named.delete(listener)
        if (--subscribed === 0) {
          stopWatchingPage?.()
          stopWatchingPage = undefined
          paused = false
          leave()
        } else if (!named.size) {
          tellInterests()
          askForWanted()
        }
      }
    },
    subscribeConnection: connection.subscribe,
    connected: () => connected,
  }
}

export const liveEvents = createLiveEvents()
