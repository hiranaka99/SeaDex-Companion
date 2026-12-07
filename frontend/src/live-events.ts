import type { AllDownloadProgress, DownloadJobStatus } from '../../shared/download-contracts.js'
import { listeners } from './listeners.js'
import type { Status } from './types.js'

/** What each event of the server's event stream (`/api/events`) carries, by event name. */
export interface LiveEventData {
  /** The whole status, as `GET /api/status` answers it. */
  status: Status
  /** The latest download job, as `GET /api/download-jobs/latest` answers it: sent as the stream opens and at each change. */
  download_job: DownloadJobStatus
  /** Every download's progress, as `GET /api/downloads` answers it; sent while a download is on its way. */
  downloads: AllDownloadProgress
  /** One line written to the server log, with its id: `<epoch>.<log sequence number>`. Sent only when asked for. */
  log: { id: string; line: string }
  /**
   * Sent instead of the lines since the stream's last event id when they are not all kept on the server (or it named
   * none): read the log once. `id` names the newest line, so a client that already holds it reads nothing. Sent only
   * to a stream that asks for `log`.
   */
  log_reset: { id: string }
}

export type LiveEventName = keyof LiveEventData

/** Every event name the client listens for on the stream. */
const LIVE_EVENT_NAMES: LiveEventName[] = ['status', 'download_job', 'downloads', 'log', 'log_reset']

/**
 * The events the server sends only to a stream that asks for them (see `eventStreamUrl`). A stream asks for one while
 * a reader in any open tab subscribes to it, and stops asking once none does. Asking for `log` also brings its
 * `log_reset`, so the server logs to no stream while no Log page is open.
 */
const LIVE_OPT_IN_EVENTS: LiveEventName[] = ['log']

/** The parts of the browser's `EventSource` the client uses. */
export interface EventSourceLike {
  /** 0 while connecting, 1 while open, 2 once closed for good. */
  readonly readyState: number
  addEventListener(type: string, listener: (event: Event) => void): void
  close(): void
}

/** The parts of the browser's `BroadcastChannel` the client uses to share one stream between the tabs of an origin. */
export interface LiveChannel {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent) => void) | null
  close(): void
}

const CLOSED = 2
/** The channel the tabs of one origin share their event stream over. */
const CHANNEL_NAME = 'seadex-live-events'
/** How long a tab that wants the stream waits for a leader to answer, or for a rival to claim first. */
const ELECTION_MS = 150
/** How often the leader tells the other tabs it still holds the stream, and whether it is connected. */
const BEACON_MS = 1_000
/** How long a follower hears nothing from its leader before asking whether one is still there. */
const LEADER_TIMEOUT_MS = 3_000

/** The live events of the server, shared by every reader in the tab; see `createLiveEvents`. */
export interface LiveEvents {
  /** Calls `listener` with every event of that name; returns the function that stops it. */
  subscribe<N extends LiveEventName>(name: N, listener: (data: LiveEventData[N]) => void): () => void
  /** Calls `listener` whenever the stream connects or drops; `connected` tells which. */
  subscribeConnection(listener: () => void): () => void
  /**
   * Whether readers can leave following to the stream, so polling can wait: true while the stream is open, and while
   * the page is hidden after it was open. A hidden page closes the stream and is to read nothing until it is shown;
   * showing it reports the stream down until it is back, so every reader reads once to catch up on what it missed.
   */
  connected(): boolean
}

/** How the client shares its stream with the other tabs; every field has a browser default. */
export interface LiveEventsOptions {
  /** Opens the channel shared with the other tabs, or answers null to keep a stream of the tab's own. */
  channel?: () => LiveChannel | null
  /** Where the tab is told `pagehide` (the tab closes or navigates away) and `pageshow` (it comes back). */
  page?: EventTarget | null
  /** Whether the tab is hidden now, telling `visibilitychange` when that changes: the browser's `document`. */
  visibility?: PageVisibility | null
  /** The events the server sends only on request; see `LIVE_OPT_IN_EVENTS`. */
  optIns?: readonly LiveEventName[]
  electionMs?: number
  beaconMs?: number
  leaderTimeoutMs?: number
}

/** The parts of the browser's `document` the client reads the tab's visibility from. */
export interface PageVisibility extends EventTarget {
  readonly hidden: boolean
}

/** What tabs tell one another over the channel. `from` names the tab that sends it. */
type LiveMessage =
  /** A tab wants the stream: a leader answers with a beacon, an electing tab with a later id defers to it. */
  | { type: 'claim'; from: string }
  /** The leader holds the stream; sent every `BEACON_MS`, on each change of connection and in answer to a claim. */
  | { type: 'leader'; from: string; connected: boolean }
  /** An event the leader's stream received, as its raw data, with the stream's last event id. */
  | { type: 'event'; from: string; name: string; data: string; lastEventId: string }
  /** The leader gives the stream up; the followers elect another, who resumes after `lastEventId`. */
  | { type: 'resign'; from: string; lastEventId: string }
  /** The event names a follower's readers subscribe to, for the leader to ask its stream for the opt-in ones. */
  | { type: 'interests'; from: string; names: string[] }
  /** A follower leaves: its interests no longer count. */
  | { type: 'leave'; from: string }

/** Opens the browser's own event stream, or answers null where the browser has none. */
const openEventSource = (url: string): EventSourceLike | null =>
  typeof EventSource === 'undefined' ? null : new EventSource(url)

/** Opens the channel the tabs share, or answers null where the browser cannot share a stream. */
const openChannel = (): LiveChannel | null =>
  typeof BroadcastChannel === 'undefined' || typeof EventSource === 'undefined'
    ? null
    : new BroadcastChannel(CHANNEL_NAME)

/**
 * The address of the event stream: it asks for the opt-in events in `optIns`, and for the events after `lastEventId`
 * when it resumes another stream (the browser sends `Last-Event-ID` only when it reconnects a stream by itself).
 */
export function eventStreamUrl(optIns: readonly string[], lastEventId: string): string {
  const query = new URLSearchParams()
  if (optIns.length) query.set('opt_in', [...optIns].sort().join(','))
  if (lastEventId) query.set('last_event_id', lastEventId)
  const text = query.toString()
  return text ? `/api/events?${text}` : '/api/events'
}

/**
 * One event stream for the tab's readers: wanted while any reader subscribes to an event and the tab is shown, given up
 * when the last one leaves or the tab is hidden. The browser reconnects a stream that dropped by itself; a stream
 * refused outright (an error status, or blocked) stays closed until the tab is shown again or every reader has left and
 * one subscribes again, and the readers poll meanwhile. In a shown tab `connected` is true only between the stream's
 * open and its next error, so polling resumes the moment it drops.
 *
 * The tabs of an origin share one stream over a `BroadcastChannel`, so several tabs never use up the browser's six
 * connections per server. A tab that wants the stream claims it; a tab already holding it answers, and among tabs
 * claiming together the one with the lowest id leads. Only the leader opens the stream. It passes every event it
 * receives to the other tabs, which hand it to their readers as if their own stream had received it, and tells them
 * whether the stream is connected, so each tab's polling follows the shared stream. The leader asks its stream for an
 * opt-in event while a reader in any tab subscribes to it, swapping the stream for one that asks when that changes.
 * A leader whose readers all leave (as at sign-out) or whose tab closes gives the stream up at once, and a follower
 * that hears nothing from its leader for `leaderTimeoutMs` claims the stream itself; either way the next leader
 * resumes after the last event id any tab saw. Without `BroadcastChannel`, each tab holds a stream of its own.
 *
 * A hidden tab gives the stream up as a closing one does, so once every tab is hidden no stream is open and no tab
 * asks anything; a tab still shown keeps or takes over the stream. A tab hidden with the stream connected keeps
 * reporting it connected, so its readers poll nothing while hidden. Shown again, it reports the stream down, so each
 * reader reads once to catch up on what the stream did not replay, and wants the stream back at once: it opens it
 * after the last event id it saw, or shares the one another shown tab holds.
 */
export function createLiveEvents(
  open: (url: string) => EventSourceLike | null = openEventSource,
  {
    channel: openShared = openChannel,
    page = typeof addEventListener === 'function' ? globalThis : null,
    visibility = typeof document === 'undefined' ? null : document,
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
  /** `solo` holds a stream of its own, with no channel to share it over. */
  let role: 'idle' | 'solo' | 'electing' | 'leader' | 'follower' = 'idle'
  let shared: LiveChannel | null = null
  let stream: EventSourceLike | null = null
  /** The opt-in events the stream held now asks for. */
  let streamOptIns = ''
  let connected = false
  /** Whether `connected` reports a stream the hidden page closed; see `connected`. */
  let paused = false
  let subscribed = 0
  let lastEventId = ''
  let leaderId: string | null = null
  let heardAt = 0
  let election: ReturnType<typeof setTimeout> | undefined
  let ticking: ReturnType<typeof setInterval> | undefined
  /** The event names each follower's readers subscribe to, while this tab leads. */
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
  /** The opt-in events a reader in any tab this stream serves subscribes to. */
  const wantedOptIns = () => {
    const wanted = new Set([...ownNames(), ...[...interests.values()].flat()])
    return optIns.filter(name => wanted.has(name))
  }

  const openStream = () => {
    stream?.close()
    stream = null
    const asked = wantedOptIns()
    const opened = open(eventStreamUrl(asked, lastEventId))
    if (!opened) return
    stream = opened
    streamOptIns = asked.join(',')
    opened.addEventListener('open', () => {
      if (stream === opened) setConnected(true)
    })
    opened.addEventListener('error', () => {
      if (stream !== opened) return
      if (opened.readyState === CLOSED) stream = null
      setConnected(false)
    })
    for (const name of streamNames)
      opened.addEventListener(name, event => {
        if (stream !== opened) return
        const message = event as MessageEvent
        if (message.lastEventId) lastEventId = message.lastEventId
        const data = String(message.data)
        if (role === 'leader') post({ type: 'event', from: id, name, data, lastEventId })
        deliver(name, data)
      })
  }
  const closeStream = () => {
    stream?.close()
    stream = null
  }
  /** Swaps the leader's stream for one that asks for the opt-in events wanted now, resuming after the last event. */
  const askForWanted = () => {
    if ((role === 'leader' || role === 'solo') && stream && wantedOptIns().join(',') !== streamOptIns) openStream()
  }
  const tellInterests = () => {
    if (role === 'follower' && leaderId) post({ type: 'interests', from: id, names: ownNames() })
  }

  const lead = () => {
    election = undefined
    role = 'leader'
    leaderId = id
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
    clearTimeout(election)
    election = setTimeout(lead, electionMs)
  }
  const follow = (leader: string | null, streamConnected = false) => {
    clearTimeout(election)
    election = undefined
    closeStream()
    role = 'follower'
    leaderId = leader
    heardAt = Date.now()
    setConnected(streamConnected)
    tellInterests()
  }
  const tick = () => {
    if (role === 'leader') post({ type: 'leader', from: id, connected })
    else if (role === 'follower' && Date.now() - heardAt > leaderTimeoutMs) elect()
  }
  const receive = (message: LiveMessage) => {
    switch (message.type) {
      case 'claim':
        if (role === 'leader') post({ type: 'leader', from: id, connected })
        // An earlier id wins; this tab waits for it to lead, and claims again if it never does.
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
            heardAt = Date.now()
            setConnected(message.connected)
          } else if (leaderId === null || message.from < leaderId) follow(message.from, message.connected)
        }
        return
      case 'event':
        if (role !== 'follower' || message.from !== leaderId) return
        heardAt = Date.now()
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

  /** The tab starts wanting the stream: it shares one when it can, or opens its own. */
  const join = () => {
    shared = openShared()
    if (!shared) {
      role = 'solo'
      openStream()
      return
    }
    shared.onmessage = event => receive(event.data as LiveMessage)
    ticking = setInterval(tick, beaconMs)
    elect()
  }
  /**
   * The tab stops wanting the stream, or closes: a leader hands it over, a follower takes its interests along. A tab
   * `pausing` while hidden keeps reporting a connected stream as connected; see `connected`.
   */
  const leave = (pausing = false) => {
    if (role === 'leader') post({ type: 'resign', from: id, lastEventId })
    else if (role === 'follower') post({ type: 'leave', from: id })
    clearTimeout(election)
    clearInterval(ticking)
    election = ticking = undefined
    closeStream()
    if (shared) {
      shared.onmessage = null
      shared.close()
      shared = null
    }
    interests.clear()
    leaderId = null
    role = 'idle'
    if (pausing && connected) paused = true
    else setConnected(false)
  }
  /**
   * A hidden or departing page gives the stream up like a tab whose readers left, but keeps reporting it connected if
   * it was: its readers are to read nothing while hidden.
   */
  const pageHidden = () => {
    if (role !== 'idle') leave(true)
  }
  /** A page shown again reports the stream down, so its readers catch up, and wants it back at once. */
  const pageShown = () => {
    if (!subscribed || role !== 'idle' || visibility?.hidden) return
    if (paused) {
      paused = false
      setConnected(false)
    }
    join()
  }
  const visibilityChanged = () => (visibility?.hidden ? pageHidden() : pageShown())

  return {
    subscribe(name, listener) {
      let named = readers.get(name)
      if (!named) readers.set(name, (named = new Set()))
      const added = !named.size
      named.add(listener)
      if (subscribed++ === 0) {
        page?.addEventListener('pagehide', pageHidden)
        page?.addEventListener('pageshow', pageShown)
        visibility?.addEventListener('visibilitychange', visibilityChanged)
        if (!visibility?.hidden) join()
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
          page?.removeEventListener('pagehide', pageHidden)
          page?.removeEventListener('pageshow', pageShown)
          visibility?.removeEventListener('visibilitychange', visibilityChanged)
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

/** The live events of the server for this tab, shared with the other open tabs of the app. */
export const liveEvents = createLiveEvents()
