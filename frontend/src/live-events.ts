import { listeners } from './listeners.js'
import type { Status } from './types.js'
import { whenShownAfter } from './visible-poll.js'

/** What each event of the server's event stream (`/api/events`) carries, by event name. */
export interface LiveEventData {
  /** The whole status, as `GET /api/status` answers it. */
  status: Status
}

export type LiveEventName = keyof LiveEventData

/** Every event name the client listens for on the stream. */
const LIVE_EVENT_NAMES: LiveEventName[] = ['status']

/** The parts of the browser's `EventSource` the client uses. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: Event) => void): void
  close(): void
}

/** The heartbeat interval a stream is expected to keep until its first heartbeat names it; the server's own. */
const HEARTBEAT_MS = 20_000
/** How much longer than its heartbeat interval a stream may stay silent before it counts as down. */
const SILENCE_ALLOWED = 1.5
/** The pause before the first reopen after a stream fails; each failure in a row doubles it. */
const FIRST_REOPEN_MS = 1_000
/** The longest pause between two reopens. */
const LONGEST_REOPEN_MS = 60_000

/** The browser's timers; Node tests without a `window` use Node's own. */
const timers = (): Pick<Window, 'setTimeout' | 'clearTimeout'> => (typeof window === 'undefined' ? globalThis : window)

/** The live events of the server, shared by every reader in the tab; see `createLiveEvents`. */
export interface LiveEvents {
  /** Calls `listener` with every event of that name; returns the function that stops it. */
  subscribe<N extends LiveEventName>(name: N, listener: (data: LiveEventData[N]) => void): () => void
  /** Calls `listener` whenever the stream connects or drops; `connected` tells which. */
  subscribeConnection(listener: () => void): () => void
  /**
   * Whether the stream is connected now: it has delivered since it opened and has not failed since, so events arrive
   * as they happen and polling can wait.
   */
  connected(): boolean
}

/** Opens the browser's own event stream, or answers null where the browser has none. */
const openEventSource = (url: string): EventSourceLike | null =>
  typeof EventSource === 'undefined' ? null : new EventSource(url)

/**
 * One event stream for the tab's readers: opened when the first reader subscribes to an event, closed when the last
 * one leaves. The stream counts as connected once it delivers an event (the server's first is a heartbeat) and until
 * it fails, so a stream a buffering proxy holds back never stops the readers' polling. It fails when it reports an
 * error (dropped, refused with an error status such as the server's 429 over its stream cap, or blocked) or when it
 * stays silent for longer than half again the heartbeat interval the server names (a dead connection, or a proxy that
 * started buffering). A failed stream is closed, never left to the browser's own reconnect, and opened again after a
 * pause the page spends shown: one second, doubling with each failure in a row up to a minute, and back to one second
 * once a stream has delivered a heartbeat after connecting. A hidden page opens nothing, and showing it opens the
 * stream at once (see `whenShownAfter`). The readers poll meanwhile.
 */
export function createLiveEvents(open: (url: string) => EventSourceLike | null = openEventSource): LiveEvents {
  const readers = new Map<LiveEventName, Set<(data: never) => void>>()
  const connection = listeners()
  let stream: EventSourceLike | null = null
  let connected = false
  let subscribed = 0
  /** The heartbeat interval the server named last. */
  let heartbeatMs = HEARTBEAT_MS
  /** How many times in a row the stream failed. */
  let failures = 0
  let watchdog: number | undefined
  /** Cancels the reopen waiting, if any. */
  let reopen: (() => void) | undefined

  const setConnected = (value: boolean) => {
    if (connected === value) return
    connected = value
    connection.notify()
  }
  /** Watches for the stream's next delivery: a stream silent for longer than its heartbeat allows has failed. */
  const watch = () => {
    timers().clearTimeout(watchdog)
    watchdog = timers().setTimeout(fail, heartbeatMs * SILENCE_ALLOWED)
  }
  /** Closes the failed stream and opens another after a pause that grows with each failure in a row. */
  function fail() {
    timers().clearTimeout(watchdog)
    watchdog = undefined
    stream?.close()
    stream = null
    setConnected(false)
    const pause = Math.min(FIRST_REOPEN_MS * 2 ** failures, LONGEST_REOPEN_MS)
    failures++
    reopen = whenShownAfter(pause, () => {
      reopen = undefined
      start()
    })
  }
  /** Takes a delivery of `opened`: it is connected, and watched afresh. */
  const delivered = (opened: EventSourceLike) => {
    if (stream !== opened) return false
    watch()
    setConnected(true)
    return true
  }
  function start() {
    const opened = open('/api/events')
    if (!opened) return
    stream = opened
    watch()
    opened.addEventListener('error', () => {
      if (stream === opened) fail()
    })
    opened.addEventListener('heartbeat', event => {
      if (stream !== opened) return
      // A stream that stayed connected until its next heartbeat works: its next failure pauses only briefly.
      if (connected) failures = 0
      try {
        const named = (JSON.parse(String((event as MessageEvent).data)) as { interval_ms?: unknown }).interval_ms
        if (typeof named === 'number' && named > 0) heartbeatMs = named
      } catch {
        /* the interval named last still holds */
      }
      delivered(opened)
    })
    for (const name of LIVE_EVENT_NAMES)
      opened.addEventListener(name, event => {
        if (!delivered(opened)) return
        let data: unknown
        try {
          data = JSON.parse(String((event as MessageEvent).data))
        } catch {
          return
        }
        for (const reader of [...(readers.get(name) ?? [])]) (reader as (data: unknown) => void)(data)
      })
  }
  const finish = () => {
    timers().clearTimeout(watchdog)
    reopen?.()
    watchdog = reopen = undefined
    failures = 0
    stream?.close()
    stream = null
    setConnected(false)
  }

  return {
    subscribe(name, listener) {
      let named = readers.get(name)
      if (!named) readers.set(name, (named = new Set()))
      named.add(listener)
      if (subscribed++ === 0) start()
      let subscribing = true
      return () => {
        if (!subscribing) return
        subscribing = false
        named.delete(listener)
        if (--subscribed === 0) finish()
      }
    },
    subscribeConnection: connection.subscribe,
    connected: () => connected,
  }
}

/** The live events of the server for this tab. */
export const liveEvents = createLiveEvents()
