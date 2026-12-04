import { createAniListRuntime } from '../../server/anilist.js'
import { discardPublishedResults } from '../../server/current-results.js'
import { autocheckState, setState } from '../../server/scan-state.js'
import { resetQbRuntime } from '../../server/qbittorrent.js'
import { resetOwnedRuntime } from '../../server/download-store.js'

/** Returns the in-memory scan, results, client, ledger, and schedule state to a fresh process. */
export function resetRuntimeForTests(): void {
  createAniListRuntime()
  setState({
    running: false,
    progress: 0,
    total: 0,
    message: 'Idle',
    error: null,
    cancelled: false,
    trigger: null,
    source_errors: {},
  })
  discardPublishedResults()
  resetQbRuntime()
  resetOwnedRuntime()
  autocheckState.next = null
  autocheckState.signature = ''
  autocheckState.pending = false
}
