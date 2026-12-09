// Following one kind of server state, such as the status or the server log, through the live event stream, and
// polling for it only while the stream is down. Every follower reads, waits and drops answers by the same rule; the
// stores built on it keep only what differs between them: how to read, how to take an answer, and how often to poll.

import type { LiveEventData, LiveEventName, LiveTopic } from '../../shared/contracts.js'
import { LIVE_OPT_IN_EVENTS, type LiveEvents } from './live-events.js'
import { browserPage, whenShownAfter, type PageEnvironment } from './page-environment.js'

/**
 * The events that carry their topic's whole state (`LiveTopic`), so each replaces what a read answered. Any other
 * event, such as a log line, adds to what the last read answered.
 */
const WHOLE_STATE: Record<LiveTopic, true> = { status: true, download_job: true, downloads: true }

/** One event of `N`, named, with what it carries. */
export type LiveEventOf<N extends LiveEventName> = { [K in N]: { name: K; data: LiveEventData[K] } }[N]

/** What one kind of state is, for `followLiveTopic`. */
export interface LiveTopicSource<Answer, N extends LiveEventName> {
  /**
   * The events that bring the state. Either all carry the whole state (`LiveTopic`) or none does. An opt-in event
   * (`LIVE_OPT_IN_EVENTS`) needs no read when following starts on a connected stream: subscribing to it makes the
   * server send its own opening.
   */
  events: readonly N[]
  /**
   * Whether the topic tells an older answer from a newer one itself, as the downloads do by ledger revision. An
   * ordered topic is handed every read answer and event; any other whole-state topic is not handed a read answer
   * asked before an event, as the event is the newer answer.
   */
  ordered?: boolean
  /** Asks the server for the state. */
  read(): Promise<Answer>
  /** Takes what a read answered; returns how long to wait before polling again, or null to stop polling. */
  takeRead(answer: Answer): number | null | Promise<number | null>
  /** Takes an event of the topic. */
  takeEvent(event: LiveEventOf<N>): void | Promise<void>
  /**
   * Takes a failed read; returns how long to wait before reading again, or null to stop. While the stream is
   * connected the read is tried again only while the page is shown.
   */
  failed(error: unknown): number | null
  /** Told whether the stream is connected as following starts and at each change, before the follower acts on it. */
  connection?(connected: boolean): void
}

/**
 * Where a store that follows live topics runs: the tab's event client and the page it runs in, the browser's by
 * default. A test gives each store an event client and a page of its own, one per tab.
 */
export interface LiveTab {
  events?: LiveEvents
  page?: PageEnvironment
}

/** A topic being followed; see `followLiveTopic`. */
export interface LiveTopicFollower {
  /**
   * Reads at once, even while the stream is connected or the page is hidden. While a read is on its way, its answer
   * is taken and one more read follows it, however many are asked for meanwhile, unless every `stillNeeded` asked
   * with them answers false by then.
   */
  readNow(this: void, stillNeeded?: () => boolean): void
  /**
   * The question changed: drops the read on its way and, while the stream is down, reads at once and polls on. While
   * it is connected the next event is the answer, so it reads only when a read was still owed: one on its way, or a
   * failed one due again.
   */
  restart(this: void): void
  /** Stops following: nothing more is read, waited for or taken. */
  stop(this: void): void
}

/**
 * Follows `topic` through `events`, the server's live event stream.
 *
 * - It reads once as it starts, whether or not the stream is connected, since a connected stream sent the topic's
 *   opening before this follower listened; an opt-in topic on a connected stream is the exception.
 * - While the stream is connected, each event is taken and nothing is polled. A whole-state event that arrives while
 *   another is still being taken waits for it, and only the latest of those waiting is taken.
 * - While it is down, the topic is polled at the pace each answer names, and a stream that drops reads at once.
 * - A hidden page leaves no timer waiting and reads nothing, and showing it reads at once; a page shown again while a
 *   poll's read is on its way reads again as soon as that read is answered.
 * - A read that fails is tried again after the wait `failed` names, also while the stream is connected, until the
 *   stream drops and polling takes over.
 * - Events of a topic that does not carry its whole state wait while a read is on its way or due again, and are
 *   handed on in order once it has answered, so they follow the state it read.
 */
export function followLiveTopic<Answer, N extends LiveEventName>(
  topic: LiveTopicSource<Answer, N>,
  events: LiveEvents,
  page: PageEnvironment = browserPage,
): LiveTopicFollower {
  const wholeState = topic.events.every(name => name in WHOLE_STATE)
  const optIn = topic.events.some(name => LIVE_OPT_IN_EVENTS.includes(name))
  let stopped = false
  let connected = events.connected()
  /** Numbers each read; a read whose number is no longer the latest was dropped, and nothing it answers is taken. */
  let reads = 0
  let reading = false
  /** Counts the events that arrived, so a read can tell whether one arrived after it was asked. */
  let arrived = 0
  /** A read asked for while another was on its way: true for one that is due anyway, or what decides whether it is. */
  let followUp: true | (() => boolean) | null = null
  /**
   * Whether the page was hidden at some point while the read on its way was asked or answered: shown again, the read
   * may have been asked before what happened meanwhile. A read asked as the page is shown, as one a stream reported
   * down then asks for, needs no second one.
   */
  let hiddenWhileReading = false
  /** Whether the page was shown again while a poll's read was on its way, so the next read follows at once. */
  let shownWhileReading = false
  /** Cancels the wait for the next read: the next poll, or a failed read tried again. */
  let cancelWait: (() => void) | undefined
  /** Whether a failed read is due again while the stream is connected; events wait for it as for a read. */
  let retrying = false
  /** The latest whole-state event waiting while another is taken. */
  let waitingEvent: LiveEventOf<N> | null = null
  let takingEvent = false
  /** Events of a topic without its whole state, waiting for a read on its way or due again. */
  const held: LiveEventOf<N>[] = []

  const stopWaiting = () => {
    cancelWait?.()
    cancelWait = undefined
    retrying = false
  }

  const read = () => {
    if (stopped) return
    stopWaiting()
    const current = ++reads
    const asked = arrived
    reading = true
    hiddenWhileReading = page.hidden()
    shownWhileReading = false
    let answer: Promise<Answer>
    try {
      answer = topic.read()
    } catch (error) {
      answer = Promise.reject(error)
    }
    answer.then(
      value => void answered(current, asked, value),
      (error: unknown) => readFailed(current, error),
    )
  }

  async function answered(current: number, asked: number, answer: Answer): Promise<void> {
    if (current !== reads || stopped) return
    // A whole-state event that arrived after this read was asked is newer than its answer.
    if (wholeState && !topic.ordered && asked !== arrived) {
      reading = false
      return next(null)
    }
    let delay: number | null
    try {
      delay = await topic.takeRead(answer)
    } catch (error) {
      return readFailed(current, error)
    }
    if (current !== reads || stopped) return
    reading = false
    takeHeld()
    next(delay)
  }

  function readFailed(current: number, error: unknown): void {
    if (current !== reads || stopped) return
    reading = false
    let delay: number | null = null
    try {
      delay = topic.failed(error)
    } catch {
      /* a failure that cannot be taken is not tried again */
    }
    // A read asked for meanwhile is decided now: one no longer needed leaves the failed read to be tried again.
    const due = followUp === true || !!followUp?.()
    followUp = due ? true : null
    if (due || delay === null || !connected) {
      takeHeld()
      return next(delay)
    }
    // Events wait for the read tried again, which answers with them.
    retrying = true
    cancelWait = whenShownAfter(delay, read, page)
  }

  /** After a read answered or failed: the read asked for meanwhile, the next poll, or, on a connected stream, nothing. */
  function next(delay: number | null): void {
    if (stopped || reading) return
    const due = followUp
    followUp = null
    if (due === true || due?.()) return read()
    if (connected || delay === null) return
    cancelWait = whenShownAfter(shownWhileReading ? 0 : delay, read, page)
  }

  /** Hands an event of a topic without its whole state on as it is; one that cannot be taken holds up no other. */
  function handOn(event: LiveEventOf<N>): void {
    try {
      void topic.takeEvent(event)
    } catch {
      /* the next event is taken as usual */
    }
  }

  /** Hands on the events that waited for a read, in order, until one of them asks for another read. */
  function takeHeld(): void {
    while (!stopped && !reading && !retrying && held.length) handOn(held.shift()!)
  }

  /** Takes the latest whole-state event waiting, one at a time: one taken asynchronously holds the next back. */
  function takeEvents(): void {
    if (takingEvent) return
    takingEvent = true
    const step = (): void => {
      while (waitingEvent && !stopped) {
        const event = waitingEvent
        waitingEvent = null
        let taking: void | Promise<void>
        try {
          taking = topic.takeEvent(event)
        } catch {
          continue
        }
        if (taking instanceof Promise) {
          taking.then(step, step)
          return
        }
      }
      takingEvent = false
    }
    step()
  }

  function eventArrived(event: LiveEventOf<N>): void {
    if (stopped) return
    arrived++
    if (wholeState) {
      // The event is the fresh answer a failed read was to be tried again for.
      if (retrying && !topic.ordered) stopWaiting()
      waitingEvent = event
      return takeEvents()
    }
    if (reading || retrying) return void held.push(event)
    handOn(event)
  }

  function connectionChanged(): void {
    if (stopped) return
    const now = events.connected()
    if (now === connected) return
    connected = now
    topic.connection?.(now)
    // A connected stream brings the state: the next poll waits for it to drop.
    if (now) {
      if (!retrying) stopWaiting()
      return
    }
    stopWaiting()
    takeHeld()
    if (reading) followUp = true
    else read()
  }

  const visibilityChanged = () => {
    if (!reading) return
    if (page.hidden()) hiddenWhileReading = true
    else if (hiddenWhileReading && !connected) shownWhileReading = true
  }

  const stops = [
    ...topic.events.map(name => events.subscribe(name, data => eventArrived({ name, data }))),
    events.subscribeConnection(connectionChanged),
    page.onVisibilityChange(visibilityChanged),
  ]
  topic.connection?.(connected)
  if (!optIn || !connected) read()

  return {
    readNow(stillNeeded) {
      if (stopped) return
      if (!reading) return read()
      if (!stillNeeded) followUp = true
      else if (followUp !== true) {
        const earlier = followUp
        followUp = earlier ? () => earlier() || stillNeeded() : stillNeeded
      }
    },
    restart() {
      if (stopped) return
      // A read still owed on a connected stream, on its way or a failed one due again, is not left to an event.
      const owed = reading || retrying
      reads++
      reading = false
      followUp = null
      stopWaiting()
      if (connected && !owed) takeHeld()
      else read()
    },
    stop() {
      stopped = true
      reads++
      stopWaiting()
      held.length = 0
      waitingEvent = null
      for (const stop of stops) stop()
    },
  }
}
