import { errorMessage } from '../shared/errors.js'
import { libraryCredentialsProblem, loadConfig, readOnlyConfig, retryFailedCredentialsRead } from './config.js'
import { requireReadableCredentials } from './config-service.js'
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

export interface ImportFollowTimer {
  request(): void
  run(config: Config): Promise<void>
}

function buildImportFollowTimer(): ImportFollowTimer {
  let next = 0
  let running = false
  return {
    request() {
      next = 0
    },
    async run(config) {
      if (running || performance.now() < next) return
      next = performance.now() + IMPORT_FOLLOW_INTERVAL_MS
      const now = Date.now()
      if (!importsToFollow(config, now)) return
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

export function importFollowTimer(): ImportFollowTimer {
  currentImportFollow ??= buildImportFollowTimer()
  return currentImportFollow
}

export function createImportFollowTimer(): ImportFollowTimer {
  currentImportFollow = buildImportFollowTimer()
  return currentImportFollow
}

export function startScheduler(): NodeJS.Timeout {
  let config: Config | null = null
  const restoreSchedule = () => {
    try {
      config = loadConfig()
    } catch (error) {
      log('ERROR', `Scheduler initialization failed: ${errorMessage(error)}`)
    }
    try {
      scanCoordinator().restoreSchedule(config)
    } catch (error) {
      log('ERROR', `Scheduler initialization failed: ${errorMessage(error)}`)
    }
  }
  restoreSchedule()
  return setInterval(() => {
    void (async () => {
      try {
        retryFailedCredentialsRead()
        if (libraryCredentialsProblem()) return
        if (!config) restoreSchedule()
        void importFollowTimer().run(readOnlyConfig())
        const readConfig = () => {
          requireReadableCredentials()
          return readOnlyConfig()
        }
        await scanCoordinator().runDue(readConfig, runScan)
      } catch (error) {
        log('ERROR', `Scheduler error: ${errorMessage(error)}`)
      }
    })()
  }, SCHEDULER_TICK_MS)
}
