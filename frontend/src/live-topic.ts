import type { LiveEventData, LiveEventName, LiveTopic } from '../../shared/contracts.js'
import { LIVE_OPT_IN_EVENTS, type LiveEvents } from './live-events.js'
import { browserPage, whenShownAfter, type PageEnvironment } from './page-environment.js'

const WHOLE_STATE: Record<LiveTopic, true> = { status: true, download_job: true, downloads: true }

export type LiveEventOf<N extends LiveEventName> = { [K in N]: { name: K; data: LiveEventData[K] } }[N]

export interface LiveTopicSource<Answer, N extends LiveEventName> {
  events: readonly N[]
  ordered?: boolean
  read(): Promise<Answer>
  takeRead(answer: Answer): number | null | Promise<number | null>
  takeEvent(event: LiveEventOf<N>): void | Promise<void>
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
  const optIn = topic.events.some(name => LIVE_OPT_IN_EVENTS.includes(name))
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
  let waitingEvent: LiveEventOf<N> | null = null
  let takingEvent = false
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

  function next(delay: number | null): void {
    if (stopped || reading) return
    const due = followUp
    followUp = null
    if (due === true || due?.()) return read()
    if (connected || delay === null) return
    cancelWait = whenShownAfter(shownWhileReading ? 0 : delay, read, page)
  }

  function handOn(event: LiveEventOf<N>): void {
    try {
      void topic.takeEvent(event)
    } catch {
      /* the next event is taken as usual */
    }
  }

  function takeHeld(): void {
    while (!stopped && !reading && !retrying && held.length) handOn(held.shift()!)
  }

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
