/**
 * Runs `work` on the items in their order, at most `limit` at a time, and resolves once every item started has
 * settled. No further item is started once `stopped` answers true. `work` handles its own failures: once one throws,
 * no further item is started, and the run rejects with that first error when the items still running have settled.
 */
export async function forEachBounded<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<void>,
  stopped: () => boolean = () => false,
): Promise<void> {
  let next = 0
  let failure: { error: unknown } | undefined
  const lane = async () => {
    while (!failure && !stopped() && next < items.length) {
      const index = next++
      try {
        await work(items[index], index)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  if (failure) throw failure.error
}

/**
 * Waits for every promise, run at once, and hands each answer back as a function that returns its value or throws its
 * error. Reading the answers in order reports failures as if the work had run one after the other: the first failure
 * read is thrown, and an answer can be judged before a later one's failure is.
 */
export async function settleAll<T extends readonly unknown[] | []>(
  promises: T,
): Promise<{ -readonly [K in keyof T]: () => Awaited<T[K]> }> {
  const outcomes = await Promise.allSettled(promises)
  return outcomes.map(outcome => () => {
    if (outcome.status === 'rejected') throw outcome.reason
    return outcome.value
  }) as { -readonly [K in keyof T]: () => Awaited<T[K]> }
}
