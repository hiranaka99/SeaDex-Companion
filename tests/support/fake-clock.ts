import type { TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

/**
 * Waits for `work` while node's mocked `Date` and `setTimeout` stand still between turns of the event loop: each
 * turn moves the clock `stepMs` on, so pacing timers fire on the fake clock and real I/O still completes. Fails
 * when the work has not settled once the clock moved `limitMs`.
 */
export async function settleOnFakeClock<T>(
  timers: TestContext['mock']['timers'],
  work: Promise<T>,
  { stepMs = 10, limitMs = 60_000 }: { stepMs?: number; limitMs?: number } = {},
): Promise<T> {
  let settled = false
  const watched = work.finally(() => {
    settled = true
  })
  for (let moved = 0; !settled; moved += stepMs) {
    if (moved > limitMs) throw new Error(`the work did not settle within ${limitMs} ms of the fake clock`)
    await nextTurn()
    if (!settled) timers.tick(stepMs)
  }
  return await watched
}
