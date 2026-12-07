import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAuthenticated } from './auth.js'
import { latestDownloadJob } from './download-routes.js'
import { sendEmpty } from './http-response.js'
import { onLiveChange, type LiveTopic } from './live-changes.js'
import { route, type Route } from './router.js'
import { currentStatus } from './scan-routes.js'
import { SECURITY_HEADERS } from './security-headers.js'

/** How often an open stream carries a comment line, so proxies keep it open and a dead connection is found. */
export const HEARTBEAT_MS = 20_000
/** The least time between two events of one topic not stepped; changes in between are sent together in the later one. */
const EVENT_SPACING_MS = 50
/**
 * How often an open stream reads the topics again, for changes no owner signals, such as a rule file written or a
 * download changing phase in the ledger. Only a topic that reads differently is sent.
 */
const RECHECK_MS = 1_000

/** The headers that keep a stream from being buffered, cached or compressed on its way to the browser. */
const STREAM_HEADERS = {
  ...SECURITY_HEADERS,
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
}

/** What an event hub sends and how often. */
export interface EventHubOptions {
  /** For each topic, its whole current state: sent when a stream opens and whenever it reads differently. */
  snapshots: Partial<Record<LiveTopic, () => unknown>>
  /**
   * The topics read and sent the moment they are signalled, each change its own event, rather than at most once per
   * `EVENT_SPACING_MS`: a state whose every step the browser shows, such as each unit of a download job settling.
   */
  stepped?: LiveTopic[]
  heartbeatMs?: number
}

/** The open event streams of every server, and what they are sent; see `createEventHub`. */
export interface EventHub {
  /** Answers `response` with an event stream that stays open until the client leaves or `end` ends it. */
  open(request: IncomingMessage, response: ServerResponse): void
  /**
   * Ends the stream `response` carries; on a response that has not opened one yet, keeps it from opening, so a
   * request that arrives while the server shuts down is refused.
   */
  end(response: ServerResponse): void
}

/** One snapshot topic: how it is read, what was last sent, and the send waiting, if any. */
interface Snapshot {
  topic: LiveTopic
  read: () => unknown
  /** Sent at each signal rather than spaced; see `EventHubOptions.stepped`. */
  stepped: boolean
  sent: string | undefined
  readAt: number
  timer: NodeJS.Timeout | undefined
}

/**
 * Fans changes out to the open event streams. An owner of live state signals a change (`liveChanged` in
 * `server/live-changes.ts`); the hub reads the topic's snapshot again, at most once per `EVENT_SPACING_MS`, and sends
 * it as an event of the topic's name when it reads differently from what was last sent; a stepped topic is read and sent
 * at once, so no step of it is merged into the next. Each topic is also read again every second while a stream is
 * open, for changes nobody signalled. A new stream is sent every snapshot at once, so it needs no read of its own to
 * begin. Every stream carries a comment heartbeat, and one whose session has ended is
 * closed then. Nothing is read or timed while no stream is open.
 */
export function createEventHub({ snapshots, stepped = [], heartbeatMs = HEARTBEAT_MS }: EventHubOptions): EventHub {
  const streams = new Map<ServerResponse, IncomingMessage>()
  const refused = new WeakSet<ServerResponse>()
  const topics: Snapshot[] = Object.entries(snapshots).map(([topic, read]) => ({
    topic: topic as LiveTopic,
    read,
    stepped: stepped.includes(topic as LiveTopic),
    sent: undefined,
    readAt: 0,
    timer: undefined,
  }))
  let heartbeat: NodeJS.Timeout | undefined
  let recheck: NodeJS.Timeout | undefined

  const write = (response: ServerResponse, frame: string) => {
    if (!response.writableEnded) response.write(frame)
  }
  const frame = (event: string, data: string) => `event: ${event}\ndata: ${data}\n\n`
  const broadcast = (text: string) => {
    for (const response of streams.keys()) write(response, text)
  }

  /** Reads `snapshot` and sends it to every stream when it differs from what they were sent last. */
  const publish = (snapshot: Snapshot) => {
    if (!streams.size) return
    snapshot.readAt = Date.now()
    let data: string
    try {
      data = JSON.stringify(snapshot.read())
    } catch {
      // A topic that cannot be read now (an unreadable file) is read again on the next change or recheck.
      return
    }
    if (data === snapshot.sent) return
    snapshot.sent = data
    broadcast(frame(snapshot.topic, data))
  }
  const changed = (snapshot: Snapshot) => {
    if (snapshot.stepped) return publish(snapshot)
    if (!streams.size || snapshot.timer) return
    const wait = Math.max(0, snapshot.readAt + EVENT_SPACING_MS - Date.now())
    snapshot.timer = setTimeout(() => {
      snapshot.timer = undefined
      publish(snapshot)
    }, wait)
    snapshot.timer.unref()
  }
  for (const snapshot of topics) onLiveChange(snapshot.topic, () => changed(snapshot))

  const drop = (response: ServerResponse) => {
    if (!streams.delete(response) || streams.size) return
    clearInterval(heartbeat)
    clearInterval(recheck)
    heartbeat = recheck = undefined
    for (const snapshot of topics) {
      clearTimeout(snapshot.timer)
      snapshot.timer = undefined
      // The next stream to open is sent the snapshot afresh.
      snapshot.sent = undefined
    }
  }
  const end = (response: ServerResponse) => {
    if (!streams.has(response)) {
      refused.add(response)
      return
    }
    drop(response)
    response.end()
  }
  const beat = () => {
    for (const [response, request] of streams) {
      // Signing out or replacing the account ends the session; its streams end with it.
      if (!isAuthenticated(request)) end(response)
      else write(response, ': heartbeat\n\n')
    }
  }

  return {
    open(request, response) {
      if (refused.has(response)) return sendEmpty(response, 503)
      response.writeHead(200, STREAM_HEADERS)
      streams.set(response, request)
      response.once('close', () => drop(response))
      if (!heartbeat) {
        heartbeat = setInterval(beat, heartbeatMs)
        heartbeat.unref()
        recheck = setInterval(() => topics.forEach(changed), RECHECK_MS)
        recheck.unref()
      }
      for (const snapshot of topics) {
        const before = snapshot.sent
        publish(snapshot)
        // Unchanged since the other streams were sent it: only the new stream needs it.
        if (snapshot.sent !== undefined && snapshot.sent === before) write(response, frame(snapshot.topic, before))
      }
    },
    end,
  }
}

/** The event hub of the running server. */
export const eventHub = createEventHub({
  snapshots: { status: currentStatus, download_job: latestDownloadJob },
  stepped: ['download_job'],
})

/** Ends the event stream `response` carries, or keeps one from opening on it; see `EventHub.end`. */
export const endEventStream = (response: ServerResponse): void => eventHub.end(response)

export const eventRoutes: Route[] = [
  route('GET', '/api/events', ({ request, response }) => eventHub.open(request, response)),
]
