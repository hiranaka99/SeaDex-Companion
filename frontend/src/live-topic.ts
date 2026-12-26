import type { LiveEventData, LiveEventName, LiveTopic } from '../../shared/contracts.js'
import type { LiveEvents } from './live-events.js'
import { browserPage, whenShownAfter, type PageEnvironment } from './page-environment.js'

const WHOLE_STATE: Record<LiveTopic, true> = { status: true, download_job: true, downloads: true }

export type LiveEventOf<N extends LiveEventName> = { [K in N]: { name: K; data: LiveEventData[K] } }[N]

export interface LiveTopicSource<Answer, N extends LiveEventName> {
  events: readonly N[]
  ordered?: boolean
  read(): Promise<Answer>
  takeRead(answer: Answer): number | null
  takeEvent(event: LiveEventOf<N>): void
  failed(error: unknown): number | null
  connection?(connected: boolean): void
}

export interface LiveTab {
  events?: LiveEvents
  page?: PageEnvironment
}

export interface LiveTopicFollower {
  readNow(this: void, stillNeeded?: () => boolean): void
  restart(this: void): void
  stop(this: void): void
}

/**
 * Reads once as it starts. While the stream is connected, events are taken and nothing is polled; while it is down, the
 * topic is polled. A hidden page reads nothing until it is shown.
 */
export function followLiveTopic<Answer, N extends LiveEventName>(
  topic: LiveTopicSource<Answer, N>,
  events: LiveEvents,
  page: PageEnvironment = browserPage,
): LiveTopicFollower {
  const wholeState = topic.events.every(name => name in WHOLE_STATE)
  let stopped = false
  let connected = events.connected()
  let reads = 0
  let reading = false
  let arrived = 0
  let followUp: true | (() => boolean) | null = null
  let hiddenWhileReading = false
  let shownWhileReading = false
  let cancelWait: (() => void) | undefined
  let retrying = false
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
    topic
      .read()
      .then(answer => answered(current, asked, answer))
      .catch((error: unknown) => readFailed(current, asked, error))
  }

  /** A whole-state event that arrived after a read was asked is newer than the read, whether that answers or fails. */
  const overtaken = (asked: number) => wholeState && !topic.ordered && asked !== arrived

  function answered(current: number, asked: number, answer: Answer): void {
    if (current !== reads || stopped) return
    if (overtaken(asked)) {
      reading = false
      return next(null)
    }
    const delay = topic.takeRead(answer)
    if (current !== reads || stopped) return
    reading = false
    takeHeld()
    next(delay)
  }

  function readFailed(current: number, asked: number, error: unknown): void {
    if (current !== reads || stopped) return
    reading = false
    if (overtaken(asked)) return next(null)
    const delay = topic.failed(error)
    const due = followUp === true || !!followUp?.()
    followUp = due ? true : null
    // On a connected stream, events wait for the read tried again, which answers with them.
    if (due || delay === null || !connected) takeHeld()
    next(delay, true)
  }

  function next(delay: number | null, failed = false): void {
    if (stopped || reading) return
    const due = followUp
    followUp = null
    if (due === true || due?.()) return read()
    if (delay === null || (connected && !failed)) return
    retrying = failed
    cancelWait = whenShownAfter(shownWhileReading ? 0 : delay, read, page)
  }

  function takeHeld(): void {
    while (!stopped && !reading && !retrying && held.length) topic.takeEvent(held.shift()!)
  }

  function eventArrived(event: LiveEventOf<N>): void {
    if (stopped) return
    arrived++
    if (wholeState) {
      if (retrying && !topic.ordered) stopWaiting()
      return topic.takeEvent(event)
    }
    if (reading || retrying) return void held.push(event)
    topic.takeEvent(event)
  }

  function connectionChanged(): void {
    if (stopped) return
    const now = events.connected()
    if (now === connected) return
    connected = now
    topic.connection?.(now)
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
  read()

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
      for (const stop of stops) stop()
    },
  }
}
