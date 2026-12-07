import type { DownloadJobStatus } from '../../shared/download-contracts.js'
import { listeners } from './listeners.js'
import type { Status } from './types.js'

/** What each event of the server's event stream (`/api/events`) carries, by event name. */
export interface LiveEventData {
  /** The whole status, as `GET /api/status` answers it. */
  status: Status
  /** The latest download job, as `GET /api/download-jobs/latest` answers it: sent as the stream opens and at each change. */
  download_job: DownloadJobStatus
}

export type LiveEventName = keyof LiveEventData

/** Every event name the client listens for on the stream. */
const LIVE_EVENT_NAMES: LiveEventName[] = ['status', 'download_job']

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
}

/** Opens the browser's own event stream, or answers null where the browser has none. */
const openEventSource = (url: string): EventSourceLike | null =>
  typeof EventSource === 'undefined' ? null : new EventSource(url)

/**
 * One event stream for the tab's readers: opened when the first reader subscribes to an event, closed when the last
 * one leaves. The browser reconnects a stream that dropped by itself; a stream refused outright (an error status, or
 * blocked) stays closed until every reader has left and one subscribes again, and the readers poll meanwhile.
 * `connected` is true only between the stream's open and its next error, so polling resumes the moment it drops.
 */
export function createLiveEvents(open: (url: string) => EventSourceLike | null = openEventSource): LiveEvents {
  const readers = new Map<LiveEventName, Set<(data: never) => void>>()
  const connection = listeners()
  let stream: EventSourceLike | null = null
  let connected = false
  let subscribed = 0

  const setConnected = (value: boolean) => {
    if (connected === value) return
    connected = value
    connection.notify()
  }
  const start = () => {
    const opened = open('/api/events')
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
        for (const reader of [...(readers.get(name) ?? [])]) (reader as (data: unknown) => void)(data)
      })
  }
  const finish = () => {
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
