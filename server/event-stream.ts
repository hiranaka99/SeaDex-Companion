import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAuthenticated, requestToken } from './auth.js'
import { readOnlyConfig } from './config.js'
import { downloadClients } from './download-clients.js'
import { activeDownloads, progressSnapshot } from './download-progress.js'
import { latestDownloadJob } from './download-routes.js'
import { downloadJobs } from './download-jobs.js'
import { sendEmpty, sendJson } from './http-response.js'
import { onLiveChange } from './live-changes.js'
import { logLinesSince, onLogLine } from './logging.js'
import { route, type Route } from './router.js'
import { currentStatus } from './scan-routes.js'
import { SECURITY_HEADERS } from './security-headers.js'
import { LIVE_HEARTBEAT_MS, type LiveTopic, type LogLine, type Status } from '../shared/contracts.js'

export const MAX_STREAMS_PER_SESSION = 4
export const MAX_STREAMS = 32
export const MAX_BUFFERED_BYTES = 1024 * 1024
const EVENT_SPACING_MS = 50
const RECHECK_MS = 1_000
export const LOG_REPLAY_LINES = 500
export const DOWNLOADS_TICK_MS = 1_500

const STREAM_HEADERS = {
  ...SECURITY_HEADERS,
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
}

export interface TickedTopic {
  everyMs: number
  due(): boolean
  read(): Promise<unknown>
  current(state: unknown): boolean
}

export interface EventHubOptions {
  snapshots: Partial<Record<LiveTopic, () => unknown>>
  revisions?: Partial<Record<LiveTopic, () => number>>
  changes?: Partial<Record<LiveTopic, (state: unknown) => unknown>>
  log?: LogSource
  stepped?: LiveTopic[]
  ticked?: Partial<Record<LiveTopic, TickedTopic>>
  maxStreams?: number
  maxBufferedBytes?: number
}

export interface LogSource {
  since(id: string | null): { lines: LogLine[] | null; lastId: string }
  onLine(listener: (line: LogLine) => void): () => void
}

export interface EventHub {
  open(request: IncomingMessage, response: ServerResponse): void
  end(response: ServerResponse): void
  close(): void
}

interface Snapshot {
  topic: LiveTopic
  read: () => unknown
  revision?: () => number
  lastRevision?: number
  stepped: boolean
  change: ((state: unknown) => unknown) | undefined
  sent: string | undefined
  sentChange: string | undefined
  readAt: number
  timer: NodeJS.Timeout | undefined
}

interface Ticked extends TickedTopic {
  topic: LiveTopic
  sent: string | undefined
  state: unknown
  clock: NodeJS.Timeout | undefined
  reading: boolean
}

/**
 * Fans state changes out to the open event streams; see docs/maintainability/event-stream.md. Nothing is
 * read or timed while no stream is open. Streams over a cap get a 429, which EventSource does not retry, so that
 * browser polls instead.
 */
export function createEventHub({
  snapshots,
  revisions = {},
  log,
  changes = {},
  stepped = [],
  ticked = {},
  maxStreams = MAX_STREAMS,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
}: EventHubOptions): EventHub {
  const streams = new Map<ServerResponse, { request: IncomingMessage; id: string; largestFrame: number }>()
  const byId = new Map<string, ServerResponse>()
  const held = new Map<string | null, number>()
  const logStreams = new Set<ServerResponse>()
  let stopLines: (() => void) | undefined
  const refused = new WeakSet<ServerResponse>()
  const snapshotTopics: Snapshot[] = Object.entries(snapshots).map(([topic, read]) => ({
    topic: topic as LiveTopic,
    read,
    revision: revisions[topic as LiveTopic],
    stepped: stepped.includes(topic as LiveTopic),
    change: changes[topic as LiveTopic],
    sent: undefined,
    sentChange: undefined,
    readAt: 0,
    timer: undefined,
  }))
  const tickedTopics: Ticked[] = Object.entries(ticked).map(([topic, source]) => ({
    ...source,
    topic: topic as LiveTopic,
    sent: undefined,
    state: undefined,
    clock: undefined,
    reading: false,
  }))
  let heartbeat: NodeJS.Timeout | undefined
  let recheck: NodeJS.Timeout | undefined

  const write = (response: ServerResponse, frame: string) => {
    const stream = streams.get(response)
    if (!stream || response.writableEnded || response.destroyed) return
    const waiting = response.writableLength
    response.write(frame)
    // Node sends nothing before the next tick, so a frame just written counts as unsent however fast the client reads.
    stream.largestFrame = Math.max(stream.largestFrame, response.writableLength - waiting)
    if (response.writableLength - stream.largestFrame <= maxBufferedBytes) return
    drop(response)
    response.destroy()
  }
  const frame = (event: string, data: string, id?: string) =>
    `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${data}\n\n`
  const heartbeatFrame = frame('heartbeat', JSON.stringify({ interval_ms: LIVE_HEARTBEAT_MS }))
  const logFrame = (line: LogLine) => frame('log', JSON.stringify(line), line.id)
  const broadcast = (text: string) => {
    for (const response of streams.keys()) write(response, text)
  }

  const readSnapshot = (snapshot: Snapshot): { data: string; change: string } | undefined => {
    snapshot.readAt = performance.now()
    try {
      const revision = snapshot.revision?.()
      if (revision !== undefined && revision === snapshot.lastRevision && snapshot.sent !== undefined)
        return { data: snapshot.sent, change: snapshot.sentChange! }
      const state = snapshot.read()
      const data = JSON.stringify(state)
      const change = snapshot.change ? JSON.stringify(snapshot.change(state)) : data
      snapshot.lastRevision = revision
      return { data, change }
    } catch {
      return undefined
    }
  }
  const send = (snapshot: Snapshot, read: { data: string; change: string }): boolean => {
    if (read.change === snapshot.sentChange) return false
    snapshot.sent = read.data
    snapshot.sentChange = read.change
    broadcast(frame(snapshot.topic, read.data))
    return true
  }
  const publish = (snapshot: Snapshot) => {
    if (!streams.size) return
    const read = readSnapshot(snapshot)
    if (read) send(snapshot, read)
  }
  const changed = (snapshot: Snapshot) => {
    if (snapshot.stepped) return publish(snapshot)
    if (!streams.size || snapshot.timer) return
    const wait = Math.max(0, snapshot.readAt + EVENT_SPACING_MS - performance.now())
    snapshot.timer = setTimeout(() => {
      snapshot.timer = undefined
      publish(snapshot)
    }, wait)
    snapshot.timer.unref()
  }
  const unlisten = snapshotTopics.map(snapshot => onLiveChange(snapshot.topic, () => changed(snapshot)))
  let closed = false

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
        snapshotTopics.forEach(changed)
      })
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
    for (const source of tickedTopics) {
      clearInterval(source.clock)
      source.clock = undefined
      source.sent = source.state = undefined
    }
    for (const snapshot of snapshotTopics) {
      clearTimeout(snapshot.timer)
      snapshot.timer = undefined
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
      if (streams.size >= maxStreams || holding >= MAX_STREAMS_PER_SESSION)
        return sendJson(response, 429, { error: 'Too many live event streams' })
      response.writeHead(200, STREAM_HEADERS)
      response.flushHeaders()
      const id = randomUUID()
      streams.set(response, { request, id, largestFrame: 0 })
      byId.set(id, response)
      held.set(session, holding + 1)
      write(response, frame('heartbeat', JSON.stringify({ interval_ms: LIVE_HEARTBEAT_MS, stream: id })))
      response.once('close', () => drop(response))
      if (!heartbeat) {
        heartbeat = setInterval(beat, LIVE_HEARTBEAT_MS)
        heartbeat.unref()
        recheck = setInterval(() => snapshotTopics.forEach(changed), RECHECK_MS)
        recheck.unref()
        for (const source of tickedTopics) {
          source.clock = setInterval(() => tick(source), source.everyMs)
          source.clock.unref()
        }
      }
      for (const snapshot of snapshotTopics) {
        const read = readSnapshot(snapshot)
        const data = read ? (send(snapshot, read) ? undefined : read.data) : snapshot.sent
        if (data !== undefined) write(response, frame(snapshot.topic, data))
      }
      for (const source of tickedTopics)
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

const query = (request: IncomingMessage) => new URL(request.url ?? '/', 'http://localhost').searchParams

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

export function downloadProgressTopic(
  read: () => Promise<unknown> = async () => {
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

const pauseStep = (seconds: number) => (seconds < 90 ? Math.ceil(seconds / 10) * 10 : Math.ceil(seconds / 60) * 60)

/** A provider's pause counts down every second, so only a step of its wait counts as a change. */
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

export const eventHub = createEventHub({
  snapshots: { status: currentStatus, download_job: latestDownloadJob },
  revisions: { download_job: downloadJobs.revision },
  changes: { status: statusChanges },
  stepped: ['download_job'],
  ticked: { downloads: downloadProgressTopic() },
  log: { since: logLinesSince, onLine: onLogLine },
})

export const eventRoutes: Route[] = [
  route('GET', '/api/events', ({ request, response }) => eventHub.open(request, response)),
]
