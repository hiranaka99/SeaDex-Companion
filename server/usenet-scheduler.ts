import { log } from './logging.js'
import { guarded } from './lookup-flights.js'
import type { UsenetFailureCode } from '../shared/usenet-contracts.js'
import type { ProviderLookup } from './usenet-provider-types.js'

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

export interface LookupRequest<T> {
  channel: string
  background?: boolean
  signal: AbortSignal
  waitSignal?: AbortSignal
  guardMs: number
  work: () => Promise<T>
  outcome: (settled: Settled<T>) => LookupOutcome | undefined
}

export interface LookupHandle<T> {
  result: Promise<T>
  promote(): void
}

export interface LookupPacing {
  concurrency: number
  foregroundReserved: number
  foregroundMinIntervalMs: number
  backgroundMinIntervalMs: number
  maxIntervalMs: number
  pauseBaseMs: number
  pauseMaxMs: number
  transientFailuresBeforePause: number
}

export const DEFAULT_PACING: Readonly<LookupPacing> = {
  concurrency: 4,
  foregroundReserved: 1,
  foregroundMinIntervalMs: 250,
  backgroundMinIntervalMs: 2_000,
  maxIntervalMs: 15_000,
  pauseBaseMs: 30_000,
  pauseMaxMs: 10 * 60_000,
  transientFailuresBeforePause: 3,
}

const WIDEN_FACTOR = 1.5
const NARROW_FACTOR = 0.9
const NARROW_AFTER_SUCCESSES = 20

export const TRANSIENT_CODES = new Set<UsenetFailureCode>(['network', 'timeout', 'server', 'rate_limited'])

export interface LookupOutcome {
  kind: string
  code?: UsenetFailureCode
  retry_after_ms?: number
}

export interface ChannelPause {
  channel: string
  label: string
  until: number
  reason: UsenetFailureCode
}

export class ProviderPausedError extends Error {
  constructor(
    readonly channel: string,
    readonly until: number,
  ) {
    super(`${channel} is paused`)
  }
}

interface ChannelState {
  lastStartedAt: number
  widenedMs: number
  successes: number
  pausedUntil: number
  pauseEndGiven: boolean
  reason: UsenetFailureCode | undefined
  failures: number
  pauses: number
}

interface Channel extends ChannelState {
  label: string
  minimums: ChannelMinimums
}

type ChannelMinimums = Partial<Pick<LookupPacing, 'foregroundMinIntervalMs' | 'backgroundMinIntervalMs'>>

interface Waiter {
  channel: string
  background: boolean
  signal: AbortSignal
  run: () => void
  cancel: () => void
  paused: (until: number) => void
}

function describeWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  return seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`
}

const idle = (): ChannelState => ({
  lastStartedAt: 0,
  widenedMs: 0,
  successes: 0,
  pausedUntil: 0,
  pauseEndGiven: false,
  reason: undefined,
  failures: 0,
  pauses: 0,
})

export class LookupScheduler {
  private readonly pacing: LookupPacing
  private readonly channels = new Map<string, Channel>()
  private readonly waiting: Waiter[] = []
  private active = 0
  private timer?: NodeJS.Timeout
  private clockRead = -Infinity

  constructor(
    pacing: Partial<LookupPacing> = {},
    private readonly now: () => number = () => Date.now(),
  ) {
    this.pacing = { ...DEFAULT_PACING, ...pacing }
  }

  schedule<T>(request: LookupRequest<T>): LookupHandle<T> {
    const { slot, waiter } = this.enqueue(
      request.channel,
      request.background ?? false,
      request.waitSignal ?? request.signal,
    )
    return {
      result: slot.then(() => this.runHeld(request)),
      promote: () => {
        if (!waiter.background) return
        waiter.background = false
        this.pump()
      },
    }
  }

  describe(channel: string, { label, ...minimums }: { label: string } & ChannelMinimums): void {
    const state = this.channel(channel)
    state.label = label
    for (const [key, value] of Object.entries(minimums) as [keyof ChannelMinimums, number | undefined][])
      if (value !== undefined) state.minimums[key] = value
    this.pump()
  }

  interval(channel: string, { foreground = false }: { foreground?: boolean } = {}): number {
    const state = this.channel(channel)
    const kind = foreground && !state.widenedMs ? 'foregroundMinIntervalMs' : 'backgroundMinIntervalMs'
    return Math.max(this.minimum(state, kind), state.widenedMs)
  }

  isPaused(channel: string, now = this.now()): boolean {
    return now < this.channel(channel).pausedUntil
  }

  pausedUntil(channel: string): number {
    return this.channel(channel).pausedUntil
  }

  pauses(): ChannelPause[] {
    this.followClock()
    const now = this.now()
    return [...this.channels]
      .filter(([, state]) => now < state.pausedUntil)
      .map(([channel, state]) => ({
        channel,
        label: state.label,
        until: state.pausedUntil,
        reason: state.reason || 'network',
      }))
  }

  pause(channel: string, until: number, reason: UsenetFailureCode): void {
    const state = this.channel(channel)
    if (until <= this.now() || until <= state.pausedUntil) return
    state.pausedUntil = until
    state.pauseEndGiven = true
    state.reason = reason
    this.pump()
  }

  resume(channel: string): void {
    const state = this.channel(channel)
    state.pausedUntil = 0
    state.reason = undefined
    this.pump()
  }

  pausedFailure(channel: string, until: number): Extract<ProviderLookup, { kind: 'failed' }> {
    const { label, reason } = this.channel(channel)
    const remaining = Math.max(0, until - this.now())
    const cause = reason === 'rate_limited' ? 'is rate limiting lookups' : 'lookups are failing'
    return {
      kind: 'failed',
      code: reason || 'network',
      message: `${label} ${cause}; retrying in about ${describeWait(remaining)}`,
      retry_after_ms: remaining,
    }
  }

  recordOutcome(channel: string, outcome: LookupOutcome): void {
    const health = this.channel(channel)
    if (outcome.kind !== 'failed') {
      health.failures = 0
      health.pauses = 0
      if (++health.successes < NARROW_AFTER_SUCCESSES) return
      health.successes = 0
      const narrowed = Math.round(health.widenedMs * NARROW_FACTOR)
      health.widenedMs = narrowed > this.minimum(health, 'backgroundMinIntervalMs') ? narrowed : 0
      return
    }
    health.successes = 0
    if (!outcome.code || !TRANSIENT_CODES.has(outcome.code)) return
    health.failures++
    if (outcome.code !== 'rate_limited' && health.failures < this.pacing.transientFailuresBeforePause) return
    const now = this.now()
    const requested = outcome.retry_after_ms || 0
    // Concurrent requests that fail together escalate the pause, and widen the spacing, only once.
    if (this.isPaused(channel, now)) {
      if (now + requested <= health.pausedUntil) return
      health.pausedUntil = now + requested
      health.pauseEndGiven = false
      return
    }
    if (outcome.code === 'rate_limited')
      health.widenedMs = Math.min(this.pacing.maxIntervalMs, Math.round(this.interval(channel) * WIDEN_FACTOR))
    const delay = Math.max(requested, Math.min(this.pacing.pauseBaseMs * 2 ** health.pauses, this.pacing.pauseMaxMs))
    health.pausedUntil = now + delay
    health.pauseEndGiven = false
    health.reason = outcome.code
    health.pauses++
    health.failures = 0
    log(
      'WARNING',
      `${health.label} ${outcome.code === 'rate_limited' ? 'rate limited' : 'failed'} Usenet lookups; pausing it for ${describeWait(delay)}`,
    )
  }

  private enqueue(channel: string, background: boolean, signal: AbortSignal): { slot: Promise<void>; waiter: Waiter } {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const waiter: Waiter = {
      channel,
      background,
      signal,
      run: resolve,
      cancel: () => {
        const index = this.waiting.indexOf(waiter)
        if (index !== -1) this.waiting.splice(index, 1)
        reject(signal.reason)
        this.pump()
      },
      paused: until => reject(new ProviderPausedError(channel, until)),
    }
    if (signal.aborted) {
      reject(signal.reason)
      return { slot: promise, waiter }
    }
    signal.addEventListener('abort', waiter.cancel, { once: true })
    this.waiting.push(waiter)
    this.pump()
    return { slot: promise, waiter }
  }

  private async runHeld<T>(request: LookupRequest<T>): Promise<T> {
    const { channel, signal } = request
    let settled: Settled<T>
    try {
      signal.throwIfAborted()
      settled = { ok: true, value: await guarded(request.work(), signal, request.guardMs) }
    } catch (error) {
      settled = { ok: false, error }
    }
    try {
      const outcome = signal.aborted ? undefined : request.outcome(settled)
      if (outcome) this.recordOutcome(channel, outcome)
    } finally {
      this.active--
      this.pump()
    }
    if (settled.ok) return settled.value
    throw settled.error
  }

  private pump(): void {
    const { concurrency, foregroundReserved } = this.pacing
    clearTimeout(this.timer)
    this.timer = undefined
    const startedAt = this.now()
    for (const waiter of [...this.waiting]) {
      if (waiter.background || !this.isPaused(waiter.channel, startedAt)) continue
      this.dequeue(waiter)
      waiter.paused(this.pausedUntil(waiter.channel))
    }
    while (this.active < concurrency && this.waiting.length) {
      const now = this.now()
      const ready = (waiter: Waiter) => now >= this.readyAt(waiter)
      const next =
        this.waiting.find(waiter => !waiter.background && ready(waiter)) ??
        (this.active < concurrency - foregroundReserved ? this.waiting.find(ready) : undefined)
      if (!next) break
      this.dequeue(next)
      this.active++
      this.channel(next.channel).lastStartedAt = now
      next.run()
    }
    if (this.active >= concurrency) return
    // Background waiters held back by the reserved slot need no timer: an active
    // lookup exists and its release pumps again. A timer for them would only spin.
    const backgroundBlocked = this.active >= concurrency - foregroundReserved
    let soonest = Infinity
    for (const waiter of this.waiting)
      if (!waiter.background || !backgroundBlocked) soonest = Math.min(soonest, this.readyAt(waiter))
    if (soonest === Infinity) return
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        this.pump()
      },
      Math.max(0, soonest - this.now()),
    )
  }

  reset(channel?: string): void {
    const states = channel === undefined ? this.channels.values() : [this.channel(channel)]
    for (const state of states) Object.assign(state, idle())
    this.pump()
  }

  private channel(name: string): Channel {
    this.followClock()
    let state = this.channels.get(name)
    if (!state) this.channels.set(name, (state = { label: name, minimums: {}, ...idle() }))
    return state
  }

  /** When the system clock was set back, spacing and pauses keep the time they had left when it was last read. */
  private followClock(): void {
    const previous = this.clockRead
    this.clockRead = this.now()
    const setBack = previous - this.clockRead
    if (setBack <= 0) return
    for (const state of this.channels.values()) {
      state.lastStartedAt -= setBack
      if (!state.pauseEndGiven || state.pausedUntil <= previous) state.pausedUntil -= setBack
    }
  }

  private minimum(state: Channel, kind: keyof ChannelMinimums): number {
    return state.minimums[kind] ?? this.pacing[kind]
  }

  private readyAt({ channel, background }: Waiter): number {
    const state = this.channel(channel)
    return Math.max(state.lastStartedAt + this.interval(channel, { foreground: !background }), state.pausedUntil)
  }

  private dequeue(waiter: Waiter): void {
    this.waiting.splice(this.waiting.indexOf(waiter), 1)
    waiter.signal.removeEventListener('abort', waiter.cancel)
  }
}
