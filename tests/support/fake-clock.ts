import type { TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

/**
 * Each turn of the event loop moves node's mocked clock `stepMs` on, so pacing timers fire while real I/O still
 * completes. `busy()` holds the clock while real work is in flight.
 */
export async function settleOnFakeClock<T>(
  timers: TestContext['mock']['timers'],
  work: Promise<T>,
  {
    stepMs = 10,
    limitMs = 60_000,
    busy = () => false,
  }: { stepMs?: number; limitMs?: number; busy?: () => boolean } = {},
): Promise<T> {
  let settled = false
  const watched = work.finally(() => {
    settled = true
  })
  for (let moved = 0; !settled; moved += stepMs) {
    if (moved > limitMs) throw new Error(`the work did not settle within ${limitMs} ms of the fake clock`)
    await nextTurn()
    while (!settled && busy()) await nextTurn()
    if (!settled) timers.tick(stepMs)
  }
  return await watched
}
