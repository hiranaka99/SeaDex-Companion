import { createAniListRuntime } from '../../server/anilist.js'
import { discardScanResults } from '../../server/current-results.js'
import { createScanCoordinator } from '../../server/scan-coordinator.js'
import { resetQbRuntime } from '../../server/qbittorrent.js'
import { resetOwnedRuntime } from '../../server/download-store.js'

/** Returns the in-memory scan, results, client, ledger, and schedule state to a fresh process. */
export function resetRuntimeForTests(): void {
  createAniListRuntime()
  createScanCoordinator()
  discardScanResults()
  resetQbRuntime()
  resetOwnedRuntime()
}
