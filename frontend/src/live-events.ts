import { LIVE_HEARTBEAT_MS, type LiveEventData, type LiveEventName } from '../../shared/contracts.js'
import { listeners } from './listeners.js'
import { browserPage, whenShownAfter, type PageEnvironment } from './page-environment.js'

const LIVE_EVENT_NAMES: LiveEventName[] = ['status', 'download_job', 'downloads', 'log', 'log_reset']

const LIVE_OPT_IN_EVENTS: readonly LiveEventName[] = ['log']

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: Event) => void): void
  close(): void
}

const SILENCE_ALLOWED = 1.5
const FIRST_REOPEN_MS = 1_000
const LONGEST_REOPEN_MS = 60_000

export interface LiveEvents {
  subscribe<N extends LiveEventName>(name: N, listener: (data: LiveEventData[N]) => void): () => void
  subscribeConnection(listener: () => void): () => void
  connected(): boolean
}

const openEventSource = (url: string): EventSourceLike | null =>
  typeof EventSource === 'undefined' ? null : new EventSource(url)

function eventStreamUrl(optIns: readonly string[], lastEventId: string, replaces: string): string {
  const query = new URLSearchParams()
  if (optIns.length) query.set('opt_in', optIns.join(','))
  if (lastEventId) query.set('last_event_id', lastEventId)
  if (replaces) query.set('replaces', replaces)
  const text = query.toString()
  return text ? `/api/events?${text}` : '/api/events'
}

export function createLiveEvents(
  open: (url: string) => EventSourceLike | null = openEventSource,
  page: PageEnvironment = browserPage,
): LiveEvents {
  const readers = new Map<string, Set<(data: never) => void>>()
  const connection = listeners()
  let active = false
  let stream: EventSourceLike | null = null
  let streamOptIns = ''
  let connected = false
  let paused = false
  let subscribed = 0
  let lastEventId = ''
  let streamId = ''
  let heartbeatMs = LIVE_HEARTBEAT_MS
  let failures = 0
  let watchdog: unknown
  let reopen: (() => void) | undefined
  let stopWatchingPage: (() => void) | undefined

  const setConnected = (value: boolean) => {
    if (connected === value) return
    connected = value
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
  const wantedOptIns = () => LIVE_OPT_IN_EVENTS.filter(name => readers.get(name)?.size)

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
    for (const name of LIVE_EVENT_NAMES)
      opened.addEventListener(name, event => {
        if (!delivered(opened)) return
        const message = event as MessageEvent
        if (message.lastEventId) lastEventId = message.lastEventId
        deliver(name, String(message.data))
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
    reopen = whenShownAfter(pause, openStream, page)
  }
  const askForWanted = () => {
    if (stream && wantedOptIns().join(',') !== streamOptIns) openStream()
  }

  const join = () => {
    active = true
    openStream()
  }
  const leave = (pausing = false) => {
    closeStream()
    active = false
    failures = 0
    if (pausing && connected) paused = true
    else setConnected(false)
  }
  const pageHidden = () => {
    if (active) leave(true)
  }
  const pageShown = () => {
    if (!subscribed || active || page.hidden()) return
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
      } else if (added) askForWanted()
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
        } else if (!named.size) askForWanted()
      }
    },
    subscribeConnection: connection.subscribe,
    connected: () => connected,
  }
}

export const liveEvents = createLiveEvents()
