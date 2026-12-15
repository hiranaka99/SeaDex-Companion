import type { LookupHandle, LookupOutcome, LookupScheduler } from '../../server/usenet-scheduler.js'

export interface HeldJob {
  handle: LookupHandle<LookupOutcome | undefined>
  controller: AbortController
  started: Promise<void>
  startedAt: () => number
  finish: (outcome?: LookupOutcome) => Promise<void>
}

export const NOT_ANSWERED: LookupOutcome = { kind: 'failed', code: 'network' }

export function holdJob(
  scheduler: LookupScheduler,
  channel: string,
  { background = false, guardMs = 60_000 }: { background?: boolean; guardMs?: number } = {},
): HeldJob {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<LookupOutcome | undefined>()
  let startedAt = 0
  const handle = scheduler.schedule({
    channel,
    background,
    signal: controller.signal,
    guardMs,
    work: () => {
      startedAt = Date.now()
      started.resolve()
      return answer.promise
    },
    outcome: settled => (settled.ok ? settled.value : NOT_ANSWERED),
  })
  // A job the test never finishes or that fails on purpose must not surface as an unhandled rejection.
  handle.result.catch(() => {})
  return {
    handle,
    controller,
    started: started.promise,
    startedAt: () => startedAt,
    finish: async outcome => {
      answer.resolve(outcome)
      await handle.result
    },
  }
}

export function runJob<T>(scheduler: LookupScheduler, channel: string, value: T): Promise<T> {
  return scheduler.schedule({
    channel,
    signal: new AbortController().signal,
    guardMs: 60_000,
    work: async () => value,
    outcome: () => undefined,
  }).result
}
