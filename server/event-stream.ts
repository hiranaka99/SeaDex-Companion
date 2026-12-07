import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAuthenticated } from './auth.js'
import { latestDownloadJob } from './download-routes.js'
import { sendEmpty } from './http-response.js'
import { onLiveChange, type LiveTopic } from './live-changes.js'
import { logLinesSince, onLogLine, type LogLine } from './logging.js'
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
/**
 * The most log lines a stream is replayed when it resumes: as many as the Log page shows. A client further behind,
 * such as a Log page opened again long after it was left, is sent a `log_reset` and reads the log once instead.
 */
export const LOG_REPLAY_LINES = 500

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
  /** The server log, for the streams that ask for its lines; without it, none is sent. */
  log?: LogSource
  /**
   * The topics read and sent the moment they are signalled, each change its own event, rather than at most once per
   * `EVENT_SPACING_MS`: a state whose every step the browser shows, such as each unit of a download job settling.
   */
  stepped?: LiveTopic[]
  heartbeatMs?: number
}

/** The server log as the hub reads it; `server/logging.ts` provides it. */
export interface LogSource {
  /** The lines logged after the line `id` names, or null when they are not all kept, and the newest line's id. */
  since(id: string | null): { lines: LogLine[] | null; lastId: string }
  /** Calls `listener` with every line logged from now on; returns the function that stops it. */
  onLine(listener: (line: LogLine) => void): () => void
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
 *
 * A stream that asks for log lines (`?opt_in=log`) is sent, after the snapshots, the lines logged since its last event
 * id, or a `log_reset` when they are not all kept or too many, and then each line as it is logged, as a `log` event
 * whose id is the line's. The hub hears of new lines only while such a stream is open.
 */
export function createEventHub({
  snapshots,
  log,
  stepped = [],
  heartbeatMs = HEARTBEAT_MS,
}: EventHubOptions): EventHub {
  const streams = new Map<ServerResponse, IncomingMessage>()
  /** The streams that asked for log lines, and the function that stops hearing of new lines while any is open. */
  const logStreams = new Set<ServerResponse>()
  let stopLines: (() => void) | undefined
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
  const frame = (event: string, data: string, id?: string) =>
    `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${data}\n\n`
  const logFrame = (line: LogLine) => frame('log', JSON.stringify(line), line.id)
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
    if (logStreams.delete(response) && !logStreams.size) {
      stopLines?.()
      stopLines = undefined
    }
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
  /**
   * Sends `response` the log lines logged after its last event id, or, when they are not all kept, are more than
   * `LOG_REPLAY_LINES`, or it names none, a `log_reset` naming the newest line, so the client reads the log once; then
   * every line as it is logged.
   */
  const openLog = (request: IncomingMessage, response: ServerResponse, source: LogSource) => {
    const replay = source.since(lastEventId(request))
    if (replay.lines && replay.lines.length <= LOG_REPLAY_LINES)
      for (const line of replay.lines) write(response, logFrame(line))
    else write(response, frame('log_reset', JSON.stringify({ id: replay.lastId }), replay.lastId))
    logStreams.add(response)
    stopLines ??= source.onLine(line => {
      const text = logFrame(line)
      for (const stream of logStreams) write(stream, text)
    })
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
      if (log && wantsLog(request)) openLog(request, response, log)
    },
    end,
  }
}

/** The query of a stream request, as `?opt_in=log&last_event_id=…`. */
const query = (request: IncomingMessage) => new URL(request.url ?? '/', 'http://localhost').searchParams

/**
 * Whether a stream asks for log lines: `log` among the comma-separated events of its `opt_in` parameter. A client that
 * comes to want them, or no longer does, opens a new stream with the new query, passing its last event id as
 * `last_event_id` so no line is missed (`frontend/src/live-events.ts`).
 */
const wantsLog = (request: IncomingMessage) => (query(request).get('opt_in') ?? '').split(',').includes('log')

/**
 * The id of the last event the client took: the `Last-Event-ID` header the browser sends when it reconnects a stream
 * by itself, otherwise the `last_event_id` query parameter, since a new `EventSource` cannot send headers. The header
 * comes first: the browser keeps the URL it first opened, with its older id.
 */
function lastEventId(request: IncomingMessage): string | null {
  const header = request.headers['last-event-id']
  if (typeof header === 'string' && header) return header
  return query(request).get('last_event_id') || null
}

/** The event hub of the running server. */
export const eventHub = createEventHub({
  snapshots: { status: currentStatus, download_job: latestDownloadJob },
  stepped: ['download_job'],
  log: { since: logLinesSince, onLine: onLogLine },
})

/** Ends the event stream `response` carries, or keeps one from opening on it; see `EventHub.end`. */
export const endEventStream = (response: ServerResponse): void => eventHub.end(response)

export const eventRoutes: Route[] = [
  route('GET', '/api/events', ({ request, response }) => eventHub.open(request, response)),
]
