import { createAniListRuntime } from '../../server/anilist.js'
import { discardScanResults } from '../../server/current-results.js'
import { createScanCoordinator } from '../../server/scan-coordinator.js'
import { resetQbRuntime } from '../../server/qbittorrent.js'
import { resetOwnedRuntime } from '../../server/download-store.js'
import { createImportFollowTimer } from '../../server/scheduler.js'

/** Returns the in-memory scan, results, client, ledger, schedule and import follow-through state to a fresh process. */
export function resetRuntimeForTests(): void {
  createAniListRuntime()
  createScanCoordinator()
  createImportFollowTimer()
  discardScanResults()
  resetQbRuntime()
  resetOwnedRuntime()
}
