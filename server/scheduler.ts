import { errorMessage } from '../shared/errors.js'
import { readOnlyConfig } from './config.js'
import { scanCoordinator } from './scan-coordinator.js'
import { runScan } from './scan.js'
import { log } from './logging.js'
import { followImports, importsToFollow, readArrQueue } from './import-follow.js'
import { downloadClients } from './download-clients.js'
import { collectDownloadProgress } from './download-progress.js'
import { sendImportProblem } from './notifications.js'
import type { Config } from './types.js'
const SCHEDULER_TICK_MS = 5_000
const IMPORT_FOLLOW_INTERVAL_MS = 60_000

/** Times the import follow-through: when the next import check runs, and whether one is running. */
export interface ImportFollowTimer {
  /** Runs the next import check on the following scheduler tick instead of waiting out the interval. */
  request(): void
  /** Runs an import check if one is due and none is running, at most once a minute. */
  run(config: Config, now?: number): Promise<void>
}

function buildImportFollowTimer(): ImportFollowTimer {
  let next = 0
  let running = false
  return {
    request() {
      next = 0
    },
    async run(config, now = Date.now()) {
      if (running || now < next) return
      next = now + IMPORT_FOLLOW_INTERVAL_MS
      if (!importsToFollow(now)) return
      running = true
      try {
        await followImports(config, {
          readProgress: currentConfig => collectDownloadProgress(currentConfig, downloadClients(currentConfig)),
          readQueue: readArrQueue,
          notify: sendImportProblem,
          requestScan: (instance, itemId) => scanCoordinator().queueImport(instance, itemId, now / 1000),
          scanRunning: () => scanCoordinator().scanning(),
          now: () => now,
        })
      } catch (error) {
        log('WARNING', `Import follow-up failed: ${errorMessage(error)}`)
      } finally {
        running = false
      }
    },
  }
}

let currentImportFollow: ImportFollowTimer | undefined

/** The import follow-through timer in use: the server's, or the one created last. */
export function importFollowTimer(): ImportFollowTimer {
  currentImportFollow ??= buildImportFollowTimer()
  return currentImportFollow
}

/** Creates a fresh import follow-through timer, with a check due at once and none running, and puts it in use. */
export function createImportFollowTimer(): ImportFollowTimer {
  currentImportFollow = buildImportFollowTimer()
  return currentImportFollow
}

/**
 * Restores the scan schedule and, every tick, follows imports and asks the scan coordinator to start the scan the
 * schedule or the queue has due.
 */
export function startScheduler(): NodeJS.Timeout {
  let config: Config | null = null
  try {
    config = readOnlyConfig()
  } catch (error) {
    log('ERROR', `Scheduler initialization failed: ${errorMessage(error)}`)
  }
  try {
    // Without a configuration the saved schedule is still restored, to be followed once the configuration reads.
    scanCoordinator().restoreSchedule(config)
  } catch (error) {
    log('ERROR', `Scheduler initialization failed: ${errorMessage(error)}`)
  }
  return setInterval(() => {
    void (async () => {
      try {
        const config = readOnlyConfig()
        void importFollowTimer().run(config)
        await scanCoordinator().runDue(config, runScan)
      } catch (error) {
        log('ERROR', `Scheduler error: ${errorMessage(error)}`)
      }
    })()
  }, SCHEDULER_TICK_MS)
}
