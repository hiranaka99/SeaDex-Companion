import { log } from './logging.js'
import type { LookupHandle } from './usenet-scheduler.js'

export class LookupEpoch {
  private value = 0
  private readonly tables = new Set<{ cancelAll(): void }>()

  stamp(): () => boolean {
    const at = this.value
    return () => at === this.value
  }

  invalidate(): void {
    this.value++
    for (const table of this.tables) table.cancelAll()
  }

  attach(table: { cancelAll(): void }): void {
    this.tables.add(table)
  }
}

export class Flight<T> {
  promise!: Promise<T>
  private readonly controller = new AbortController()
  private readonly jobs = new Set<LookupHandle<unknown>>()
  private backgroundWork: boolean
  private readonly stamp: () => boolean

  constructor(background: boolean, stamp: () => boolean) {
    this.backgroundWork = background
    this.stamp = stamp
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get background(): boolean {
    return this.backgroundWork
  }

  get current(): boolean {
    return this.stamp() && !this.controller.signal.aborted
  }

  abort(): void {
    this.controller.abort()
  }

  promote(): void {
    if (!this.backgroundWork) return
    this.backgroundWork = false
    for (const job of this.jobs) job.promote()
  }

  async wait<V>(job: LookupHandle<V>): Promise<V> {
    this.jobs.add(job)
    try {
      return await job.result
    } finally {
      this.jobs.delete(job)
    }
  }
}

export type Running<T, X extends object = object> = Flight<T> & X

export class FlightTable<T, X extends object = object> {
  private running = new Map<string, Running<T, X>>()

  constructor(readonly epoch = new LookupEpoch()) {
    epoch.attach(this)
  }

  has(key: string): boolean {
    return this.running.has(key)
  }

  get(key: string): Running<T, X> | undefined {
    return this.running.get(key)
  }

  flights(): Running<T, X>[] {
    return [...this.running.values()]
  }

  join(key: string, background: boolean): Running<T, X> | undefined {
    const flight = this.running.get(key)
    if (flight && !background) flight.promote()
    return flight
  }

  start(
    key: string,
    { background, ...extras }: { background: boolean } & X,
    run: (flight: Running<T, X>) => Promise<T>,
  ): Running<T, X> {
    this.running.get(key)?.abort()
    const flight = Object.assign(new Flight<T>(background, this.epoch.stamp()), extras) as Running<T, X>
    flight.promise = Promise.resolve()
      .then(() => run(flight))
      .finally(() => {
        if (this.running.get(key) === flight) this.running.delete(key)
      })
    this.running.set(key, flight)
    return flight
  }

  cancel(key: string): void {
    const flight = this.running.get(key)
    if (!flight) return
    this.running.delete(key)
    flight.abort()
  }

  cancelAll(): void {
    const cancelled = this.running
    this.running = new Map()
    for (const flight of cancelled.values()) flight.abort()
  }
}

export class LookupGuardTimeout extends Error {
  constructor() {
    super('lookup exceeded the wall-clock guard')
  }
}

export async function guarded<T>(work: Promise<T>, signal: AbortSignal, guardMs: number): Promise<T> {
  const stop = Promise.withResolvers<never>()
  const cancel = () => stop.reject(signal.reason)
  const timer = setTimeout(() => stop.reject(new LookupGuardTimeout()), guardMs)
  timer.unref?.()
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    return await Promise.race([work, stop.promise])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export class WarningThrottle {
  private readonly last = new Map<string, { at: number; message: string }>()
  private readonly intervalMs: number
  private readonly write: (message: string) => void
  private readonly now: () => number

  constructor({
    intervalMs = 60_000,
    write = message => log('WARNING', message),
    now = Date.now,
  }: { intervalMs?: number; write?: (message: string) => void; now?: () => number } = {}) {
    this.intervalMs = intervalMs
    this.write = write
    this.now = now
  }

  warn(subject: string, message: string): void {
    const at = this.now()
    const previous = this.last.get(subject)
    if (previous?.message === message && at - previous.at < this.intervalMs) return
    this.last.set(subject, { at, message })
    this.write(message)
  }

  clear(): void {
    this.last.clear()
  }
}
