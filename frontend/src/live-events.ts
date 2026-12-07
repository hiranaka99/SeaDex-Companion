import { listeners } from './listeners.js'
import type { Status } from './types.js'

/** What each event of the server's event stream (`/api/events`) carries, by event name. */
export interface LiveEventData {
  /** The whole status, as `GET /api/status` answers it. */
  status: Status
  /** One line written to the server log, with its id: `<epoch>.<log sequence number>`. Sent only when asked for. */
  log: { id: string; line: string }
  /**
   * The lines since the last log event id the stream named are not all kept on the server (or it named none): read
   * the log once. `id` names the newest line, so a client that already holds it reads nothing.
   */
  log_reset: { id: string }
}

export type LiveEventName = keyof LiveEventData

/** Every event name the client listens for on the stream. */
const LIVE_EVENT_NAMES: LiveEventName[] = ['status', 'log', 'log_reset']

/**
 * The events the server sends only to a stream that asks for them, each with the query parameter that asks. The
 * stream asks for an event while it has a reader, so the server logs to no stream while no Log page is open.
 */
const OPT_IN: Partial<Record<LiveEventName, string>> = { log: 'log=1', log_reset: 'log=1' }

/** The parts of the browser's `EventSource` the client uses. */
export interface EventSourceLike {
  /** 0 while connecting, 1 while open, 2 once closed for good. */
  readonly readyState: number
  addEventListener(type: string, listener: (event: Event) => void): void
  close(): void
}

const CLOSED = 2

/** The live events of the server, shared by every reader in the tab; see `createLiveEvents`. */
export interface LiveEvents {
  /** Calls `listener` with every event of that name; returns the function that stops it. */
  subscribe<N extends LiveEventName>(name: N, listener: (data: LiveEventData[N]) => void): () => void
  /** Calls `listener` whenever the stream connects or drops; `connected` tells which. */
  subscribeConnection(listener: () => void): () => void
  /** Whether the stream is open now, so events arrive as they happen and polling can wait. */
  connected(): boolean
  /**
   * Opens the stream again, if one is open or connecting, asking for what its readers want now and naming the last
   * log event it took as `last_event_id`, so the server sends the lines since. Readers keep their subscriptions.
   */
  reopen(): void
}

/** Opens the browser's own event stream, or answers null where the browser has none. */
const openEventSource = (url: string): EventSourceLike | null =>
  typeof EventSource === 'undefined' ? null : new EventSource(url)

/**
 * One event stream for the tab's readers: opened when the first reader subscribes to an event, closed when the last
 * one leaves. The browser reconnects a stream that dropped by itself; a stream refused outright (an error status, or
 * blocked) stays closed until every reader has left and one subscribes again, and the readers poll meanwhile.
 * `connected` is true only between the stream's open and its next error, so polling resumes the moment it drops.
 *
 * Events the server sends only when asked (`log`, `log_reset`) are asked for in the stream's query while they have a
 * reader: the first reader of one, and the last to leave, reopen the stream with the new query (see `reopen`). That
 * is the one way to change what the stream carries, so a tab that reads events for others (#285) asks by subscribing.
 * Reopening is not a drop: `connected` stays as it was until the new stream opens or fails.
 */
export function createLiveEvents(open: (url: string) => EventSourceLike | null = openEventSource): LiveEvents {
  const readers = new Map<LiveEventName, Set<(data: never) => void>>()
  const connection = listeners()
  let stream: EventSourceLike | null = null
  let connected = false
  let subscribed = 0
  /** The id of the last log event taken since log events were first asked for, so a reopen resumes after it. */
  let lastLogId = ''

  /** The query that asks for the opt-in events that have readers, such as `log=1`; empty when none has. */
  const asking = () =>
    [
      ...new Set(LIVE_EVENT_NAMES.filter(name => OPT_IN[name] && readers.get(name)?.size).map(name => OPT_IN[name])),
    ].join('&')
  const url = () => {
    const query = asking()
    if (!query) return '/api/events'
    return `/api/events?${query}${lastLogId ? `&last_event_id=${encodeURIComponent(lastLogId)}` : ''}`
  }
  const setConnected = (value: boolean) => {
    if (connected === value) return
    connected = value
    connection.notify()
  }
  const start = () => {
    if (!asking()) lastLogId = ''
    const opened = open(url())
    if (!opened) return
    stream = opened
    opened.addEventListener('open', () => {
      if (stream === opened) setConnected(true)
    })
    opened.addEventListener('error', () => {
      if (stream !== opened) return
      if (opened.readyState === CLOSED) stream = null
      setConnected(false)
    })
    for (const name of LIVE_EVENT_NAMES)
      opened.addEventListener(name, event => {
        if (stream !== opened) return
        let data: unknown
        try {
          data = JSON.parse(String((event as MessageEvent).data))
        } catch {
          return
        }
        // Only log events carry an id; the browser resumes after it by itself, a reopen through the query.
        const id = (event as MessageEvent).lastEventId
        if (id) lastLogId = id
        for (const reader of [...(readers.get(name) ?? [])]) (reader as (data: unknown) => void)(data)
      })
  }
  const reopen = () => {
    if (!stream) return
    stream.close()
    start()
  }
  const finish = () => {
    stream?.close()
    stream = null
    lastLogId = ''
    setConnected(false)
  }

  return {
    subscribe(name, listener) {
      let named = readers.get(name)
      if (!named) readers.set(name, (named = new Set()))
      const before = asking()
      named.add(listener)
      if (subscribed++ === 0) start()
      else if (asking() !== before) reopen()
      let subscribing = true
      return () => {
        if (!subscribing) return
        subscribing = false
        const was = asking()
        named.delete(listener)
        if (--subscribed === 0) finish()
        else if (asking() !== was) reopen()
      }
    },
    subscribeConnection: connection.subscribe,
    connected: () => connected,
    reopen,
  }
}

/** The live events of the server for this tab. */
export const liveEvents = createLiveEvents()
