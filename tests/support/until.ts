import assert from 'node:assert/strict'

const TIMEOUT_MS = 5_000
// Taken before a test mocks the timers.
const realTimeout = globalThis.setTimeout

export async function until(
  condition: () => boolean | Promise<boolean>,
  what = 'the awaited condition held',
): Promise<void> {
  const deadline = performance.now() + TIMEOUT_MS
  while (!(await condition())) {
    if (performance.now() > deadline) assert.fail(`timed out waiting until ${what}`)
    await new Promise(resolve => realTimeout(resolve, 2))
  }
}
