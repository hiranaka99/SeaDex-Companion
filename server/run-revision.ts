import { randomUUID } from 'node:crypto'

/**
 * Tells this run's revisions from an earlier run's. Counters start again at 0 on every start, so without it a revision
 * from before a restart could name a different state.
 */
const bootId = randomUUID()

/** A revision of something this server run holds in memory: it moves with every `bump`, and with every restart. */
export interface RunRevision {
  /** Records a change, so the next `current()` differs from every earlier one. */
  bump(): void
  /**
   * Names the state as of the last bump in this run of the server, as `<run>:<count>`; the browser orders the revisions
   * of one run by their count (`revisionBefore` in `shared/download-contracts.ts`).
   */
  current(): string
}

/** A new revision at 0; `bumped`, when given, is called after every bump, as to tell others of the change. */
export function runRevision(bumped?: () => void): RunRevision {
  let count = 0
  return {
    bump: () => {
      count += 1
      bumped?.()
    },
    current: () => `${bootId}:${count}`,
  }
}
