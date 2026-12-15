import { createAniListRuntime } from '../../server/anilist.js'
import { discardScanResults } from '../../server/current-results.js'
import { createScanCoordinator } from '../../server/scan-coordinator.js'
import { resetQbRuntime } from '../../server/qbittorrent.js'
import { resetOwnedRuntime } from '../../server/download-store.js'
import { createImportFollowTimer } from '../../server/scheduler.js'

export function resetRuntimeForTests(): void {
  createAniListRuntime()
  createScanCoordinator()
  createImportFollowTimer()
  discardScanResults()
  resetQbRuntime()
  resetOwnedRuntime()
}
