import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAuthenticated, requestToken } from './auth.js'
import { readOnlyConfig } from './config.js'
import { downloadClients } from './download-clients.js'
import { activeDownloads, progressSnapshot } from './download-progress.js'
import { latestDownloadJob } from './download-routes.js'
import { sendEmpty, sendJson } from './http-response.js'
import { onLiveChange, type LiveTopic } from './live-changes.js'
import { logLinesSince, onLogLine, type LogLine } from './logging.js'
import { route, type Route } from './router.js'
import { currentStatus } from './scan-routes.js'
import { SECURITY_HEADERS } from './security-headers.js'
import type { Status } from '../shared/contracts.js'

/**
 * How often an open stream carries a `heartbeat` event, so proxies keep it open and the browser finds a stream that
 * stopped delivering (a dead connection, or a proxy holding events back).
 */
export const HEARTBEAT_MS = 20_000
/**
 * The most streams one session holds open at once. A browser shares one session among its tabs; a few spare places
 * cover tabs that each hold a stream and a stream being replaced, and a browser over the cap polls instead.
 */
export const MAX_STREAMS_PER_SESSION = 4
/** The most streams the server holds open at once, over every session. */
export const MAX_STREAMS = 32
/**
 * The most a stream may hold unsent, past what the connection itself buffers. A client that reads its stream takes
 * each event as it comes, so only one that stopped reading (a frozen tab, a stalled connection) falls this far behind;
 * its stream is ended rather than kept growing, and the client reopens it after the last event it took.
 */
export const MAX_BUFFERED_BYTES = 1024 * 1024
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
/**
 * How often an open stream reads download progress while a download is on its way: just past the life of a shared
 * progress read (`PROGRESS_SNAPSHOT_TTL_MS`), so each tick asks the clients afresh and a tab still polling shares it.
 */
export const DOWNLOADS_TICK_MS = 1_500

/** The headers that keep a stream from being buffered, cached or compressed on its way to the browser. */
const STREAM_HEADERS = {
  ...SECURITY_HEADERS,
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
}

/**
 * A topic read on a clock rather than on a signal, because nothing in the server learns of its changes: download
 * progress lives in the download clients.
 */
export interface TickedTopic {
  everyMs: number
  /** Whether there is anything to read now; asked on every tick, so it must read nothing remote. */
  due(): boolean
  /** The topic's whole current state. */
  read(): Promise<unknown>
  /**
   * Whether `state`, the last state read and sent, still holds, so a new stream may be sent it rather than wait for the
   * next read; asked as a stream opens, so it must read nothing remote. A state that may be stale is not sent.
   */
  current(state: unknown): boolean
}

/** What an event hub sends and how often. */
export interface EventHubOptions {
  /** For each topic, its whole current state: sent when a stream opens and whenever it reads differently. */
  snapshots: Partial<Record<LiveTopic, () => unknown>>
  /**
   * For a snapshot topic not all of whose state is worth an event, the part that is: the topic is sent, whole, only
   * when that part reads differently from when it was last sent. A new stream is sent the whole state as it reads now.
   */
  changes?: Partial<Record<LiveTopic, (state: unknown) => unknown>>
  /** The server log, for the streams that ask for its lines; without it, none is sent. */
  log?: LogSource
  /**
   * The topics read and sent the moment they are signalled, each change its own event, rather than at most once per
   * `EVENT_SPACING_MS`: a state whose every step the browser shows, such as each unit of a download job settling.
   */
  stepped?: LiveTopic[]
  /**
   * For each topic, how it is read on a clock while a stream is open: one read per tick for every stream, sent when it
   * reads differently from what was last sent. A new stream is sent what was last sent, if anything, while the topic
   * says it is still current.
   */
  ticked?: Partial<Record<LiveTopic, TickedTopic>>
  heartbeatMs?: number
  /** The most streams open at once; see `MAX_STREAMS`. */
  maxStreams?: number
  /** The most one stream may hold unsent; see `MAX_BUFFERED_BYTES`. */
  maxBufferedBytes?: number
  /** The most streams one session holds open at once; see `MAX_STREAMS_PER_SESSION`. */
  maxStreamsPerSession?: number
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
  /**
   * Answers `response` with an event stream that stays open until the client leaves or `end` ends it, or refuses it
   * with a 429 when the server or the request's session holds as many streams as it may.
   */
  open(request: IncomingMessage, response: ServerResponse): void
  /**
   * Ends the stream `response` carries; on a response that has not opened one yet, keeps it from opening, so a
   * request that arrives while the server shuts down is refused.
   */
  end(response: ServerResponse): void
  /**
   * Ends every stream, stops hearing the owners' signals and refuses every stream asked for from now on with a 503:
   * a hub made for one test, or one whose server is gone, holds nothing afterwards.
   */
  close(): void
}

/** One snapshot topic: how it is read, what was last sent, and the send waiting, if any. */
interface Snapshot {
  topic: LiveTopic
  read: () => unknown
  /** Sent at each signal rather than spaced; see `EventHubOptions.stepped`. */
  stepped: boolean
  /** The part of its state whose change is sent; see `EventHubOptions.changes`. */
  change: ((state: unknown) => unknown) | undefined
  /** What was last sent, and the part of it that counts as a change. */
  sent: string | undefined
  sentChange: string | undefined
  readAt: number
  timer: NodeJS.Timeout | undefined
}

/** One ticked topic: how it is read, what was last sent, its clock, and whether a read is on its way. */
interface Ticked extends TickedTopic {
  topic: LiveTopic
  /** What was last sent, as sent and as read. */
  sent: string | undefined
  state: unknown
  clock: NodeJS.Timeout | undefined
  reading: boolean
}

/**
 * Fans changes out to the open event streams. An owner of live state signals a change (`liveChanged` in
 * `server/live-changes.ts`); the hub reads the topic's snapshot again, at most once per `EVENT_SPACING_MS`, and sends
 * it as an event of the topic's name when it reads differently from what was last sent; a stepped topic is read and sent
 * at once, so no step of it is merged into the next. Each topic is also read again every second while a stream is
 * open, for changes nobody signalled. A new stream is sent every snapshot at once, so it needs no read of its own to
 * begin. A ticked topic (`ticked`) is read on its own clock instead, once per tick for every stream and only while it
 * has something to read. Every stream carries a `heartbeat` event as it opens and every `heartbeatMs`, naming that
 * interval so the browser knows how long a silent stream may stay open; one whose session has ended is closed at its
 * heartbeat. The opening heartbeat also names the stream (`stream`), so a client that swaps it for another names it
 * in the new one's `replaces` query parameter, and the hub ends it before counting the new one: a swap never counts
 * twice against a cap, however late the server learns the client closed it. Only a stream of the same session is
 * ended so. Streams over `maxStreams`, or over `maxStreamsPerSession` for one session, are refused with a 429,
 * which the browser's EventSource does not retry, so that browser polls. Nothing is read or timed while no stream is
 * open.
 *
 * A stream that asks for log lines (`?opt_in=log`) is sent, after the snapshots, the lines logged since its last event
 * id, or a `log_reset` when they are not all kept or too many, and then each line as it is logged, as a `log` event
 * whose id is the line's. Only log events carry an id, so a heartbeat or snapshot leaves the browser's last event id
 * on the last line it took. The hub hears of new lines only while such a stream is open.
 */
export function createEventHub({
  snapshots,
  log,
  changes = {},
  stepped = [],
  ticked = {},
  heartbeatMs = HEARTBEAT_MS,
  maxStreams = MAX_STREAMS,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
  maxStreamsPerSession = MAX_STREAMS_PER_SESSION,
}: EventHubOptions): EventHub {
  /** Each open stream's request, and the id its opening heartbeat names it by. */
  const streams = new Map<ServerResponse, { request: IncomingMessage; id: string }>()
  const byId = new Map<string, ServerResponse>()
  /** How many streams each session holds open, by session token. */
  const held = new Map<string | null, number>()
  /** The streams that asked for log lines, and the function that stops hearing of new lines while any is open. */
  const logStreams = new Set<ServerResponse>()
  let stopLines: (() => void) | undefined
  const refused = new WeakSet<ServerResponse>()
  const topics: Snapshot[] = Object.entries(snapshots).map(([topic, read]) => ({
    topic: topic as LiveTopic,
    read,
    stepped: stepped.includes(topic as LiveTopic),
    change: changes[topic as LiveTopic],
    sent: undefined,
    sentChange: undefined,
    readAt: 0,
    timer: undefined,
  }))
  const clocked: Ticked[] = Object.entries(ticked).map(([topic, source]) => ({
    ...source,
    topic: topic as LiveTopic,
    sent: undefined,
    state: undefined,
    clock: undefined,
    reading: false,
  }))
  let heartbeat: NodeJS.Timeout | undefined
  let recheck: NodeJS.Timeout | undefined

  /** Writes `frame` to `response`, ending the stream instead once its client has fallen too far behind to take it. */
  const write = (response: ServerResponse, frame: string) => {
    if (response.writableEnded || response.destroyed) return
    response.write(frame)
    if (response.writableLength <= maxBufferedBytes) return
    drop(response)
    response.destroy()
  }
  const frame = (event: string, data: string, id?: string) =>
    `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${data}\n\n`
  const heartbeatFrame = frame('heartbeat', JSON.stringify({ interval_ms: heartbeatMs }))
  const logFrame = (line: LogLine) => frame('log', JSON.stringify(line), line.id)
  const broadcast = (text: string) => {
    for (const response of streams.keys()) write(response, text)
  }

  /**
   * Reads `snapshot`: its state as sent, and the part of it that counts as a change. Undefined when it cannot be read
   * now (an unreadable file); it is read again on the next change or recheck.
   */
  const readSnapshot = (snapshot: Snapshot): { data: string; change: string } | undefined => {
    snapshot.readAt = Date.now()
    try {
      const state = snapshot.read()
      const data = JSON.stringify(state)
      return { data, change: snapshot.change ? JSON.stringify(snapshot.change(state)) : data }
    } catch {
      return undefined
    }
  }
  /** Sends what `snapshot` read to every stream when it is a change from what they were sent last; true if it was. */
  const send = (snapshot: Snapshot, read: { data: string; change: string }): boolean => {
    if (read.change === snapshot.sentChange) return false
    snapshot.sent = read.data
    snapshot.sentChange = read.change
    broadcast(frame(snapshot.topic, read.data))
    return true
  }
  /** Reads `snapshot` and sends it to every stream when it changed since they were sent it last. */
  const publish = (snapshot: Snapshot) => {
    if (!streams.size) return
    const read = readSnapshot(snapshot)
    if (read) send(snapshot, read)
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
  const unlisten = topics.map(snapshot => onLiveChange(snapshot.topic, () => changed(snapshot)))
  let closed = false

  /**
   * Reads `source` once for every stream, unless it has nothing to read or a read is still on its way. A read can
   * change what the snapshots report (a progress read saves each download's phase in the ledger, which the status
   * names), so they are read again after its event, and a reader never sees the status name a change before the event
   * that carries it.
   */
  const tick = (source: Ticked) => {
    if (source.reading || !source.due()) return
    source.reading = true
    source
      .read()
      .then(state => {
        if (!streams.size) return
        const data = JSON.stringify(state)
        if (data === source.sent) return
        source.sent = data
        source.state = state
        broadcast(frame(source.topic, data))
        topics.forEach(changed)
      })
      // A failed read is tried again on the next tick.
      .catch(() => {})
      .finally(() => {
        source.reading = false
      })
  }

  const drop = (response: ServerResponse) => {
    if (logStreams.delete(response) && !logStreams.size) {
      stopLines?.()
      stopLines = undefined
    }
    const stream = streams.get(response)
    if (!stream || !streams.delete(response)) return
    byId.delete(stream.id)
    const session = requestToken(stream.request)
    const count = (held.get(session) ?? 1) - 1
    if (count) held.set(session, count)
    else held.delete(session)
    if (streams.size) return
    clearInterval(heartbeat)
    clearInterval(recheck)
    heartbeat = recheck = undefined
    for (const source of clocked) {
      clearInterval(source.clock)
      source.clock = undefined
      source.sent = source.state = undefined
    }
    for (const snapshot of topics) {
      clearTimeout(snapshot.timer)
      snapshot.timer = undefined
      // The next stream to open is sent the snapshot afresh.
      snapshot.sent = snapshot.sentChange = undefined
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
    for (const [response, { request }] of streams) {
      // Signing out or replacing the account ends the session; its streams end with it.
      if (!isAuthenticated(request)) end(response)
      else write(response, heartbeatFrame)
    }
  }

  return {
    open(request, response) {
      if (closed || refused.has(response)) return sendEmpty(response, 503)
      const session = requestToken(request)
      // A client swapping its stream for another names the one it replaces, which is ended first, so a swap never
      // counts twice against the cap however soon the server learns that the client closed it.
      const replaced = byId.get(query(request).get('replaces') ?? '')
      const replacedRequest = replaced && streams.get(replaced)?.request
      if (replaced && replacedRequest && requestToken(replacedRequest) === session) end(replaced)
      const holding = held.get(session) ?? 0
      if (streams.size >= maxStreams || holding >= maxStreamsPerSession)
        return sendJson(response, 429, { error: 'Too many live event streams' })
      response.writeHead(200, STREAM_HEADERS)
      // Sent now, not with the first event, so the client knows the stream is open even when nothing is sent yet.
      response.flushHeaders()
      const id = randomUUID()
      streams.set(response, { request, id })
      byId.set(id, response)
      held.set(session, holding + 1)
      write(response, frame('heartbeat', JSON.stringify({ interval_ms: heartbeatMs, stream: id })))
      response.once('close', () => drop(response))
      if (!heartbeat) {
        heartbeat = setInterval(beat, heartbeatMs)
        heartbeat.unref()
        recheck = setInterval(() => topics.forEach(changed), RECHECK_MS)
        recheck.unref()
        for (const source of clocked) {
          source.clock = setInterval(() => tick(source), source.everyMs)
          source.clock.unref()
        }
      }
      for (const snapshot of topics) {
        const read = readSnapshot(snapshot)
        // Not changed since the other streams were sent it, or not readable now: only the new stream needs it, as it
        // reads now or else as last sent.
        const data = read ? (send(snapshot, read) ? undefined : read.data) : snapshot.sent
        if (data !== undefined) write(response, frame(snapshot.topic, data))
      }
      for (const source of clocked)
        if (source.sent !== undefined && source.current(source.state)) write(response, frame(source.topic, source.sent))
      if (log && wantsLog(request)) openLog(request, response, log)
    },
    end,
    close() {
      closed = true
      for (const stop of unlisten.splice(0)) stop()
      for (const response of [...streams.keys()]) end(response)
    },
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

/**
 * Download progress as a ticked topic: read only while the ledger has a download on its way, through the progress
 * reader the polling views share (`progressSnapshot`), or through `read` in its place. Progress read before the ledger
 * last changed (a download sent, finished or removed since, as from another browser) is not sent to a new stream.
 */
export function downloadProgressTopic(
  read: () => Promise<unknown> = () => {
    const config = readOnlyConfig()
    return progressSnapshot(config, downloadClients(config))
  },
): TickedTopic {
  return {
    everyMs: DOWNLOADS_TICK_MS,
    due: () => activeDownloads().count > 0,
    read,
    current: state => (state as { revision?: unknown } | undefined)?.revision === activeDownloads().revision,
  }
}

/** The wait a provider pause names, in the steps worth an event: tens of seconds under a minute and a half, then minutes. */
const pauseStep = (seconds: number) => (seconds < 90 ? Math.ceil(seconds / 10) * 10 : Math.ceil(seconds / 60) * 60)

/**
 * The part of the status whose change is worth a `status` event: all of it, but a Usenet provider's pause counts only
 * as its wait moves a step (`pauseStep`), as the sidebar words it in seconds or minutes. The wait counts down every
 * second, which would otherwise send the status every second for as long as a provider stays paused. The status
 * endpoint still answers the wait to the second, and a status sent for any reason carries it so.
 */
export function statusChanges(state: unknown): unknown {
  const status = state as Status
  const paused = status.usenet_prefetch?.paused
  if (!paused) return status
  return {
    ...status,
    usenet_prefetch: {
      ...status.usenet_prefetch,
      paused: paused.map(pause => ({ ...pause, resume_in_seconds: pauseStep(pause.resume_in_seconds) })),
    },
  }
}

/** The event hub of the running server. */
export const eventHub = createEventHub({
  snapshots: { status: currentStatus, download_job: latestDownloadJob },
  changes: { status: statusChanges },
  stepped: ['download_job'],
  ticked: { downloads: downloadProgressTopic() },
  log: { since: logLinesSince, onLine: onLogLine },
})

/** Ends the event stream `response` carries, or keeps one from opening on it; see `EventHub.end`. */
export const endEventStream = (response: ServerResponse): void => eventHub.end(response)

export const eventRoutes: Route[] = [
  route('GET', '/api/events', ({ request, response }) => eventHub.open(request, response)),
]
