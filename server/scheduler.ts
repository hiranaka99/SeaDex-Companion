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

/** Events saying an import needs a person. They bring the next import check forward. */
const ATTENTION_EVENTS = new Set(['manualinteractionrequired'])

/** True for a webhook event that reports an import waiting for manual interaction. */
export function isImportAttentionEvent(eventType: unknown): boolean {
  return ATTENTION_EVENTS.has(String(eventType || '').toLowerCase())
}

let nextImportFollow = 0
let followingImports = false
/** Runs the next import check on the following scheduler tick instead of waiting out the interval. */
export function requestImportFollow(): void {
  nextImportFollow = 0
}

export async function processImportFollow(config: Config, now = Date.now()): Promise<void> {
  if (followingImports || now < nextImportFollow) return
  nextImportFollow = now + IMPORT_FOLLOW_INTERVAL_MS
  if (!importsToFollow(now)) return
  followingImports = true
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
    followingImports = false
  }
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
        void processImportFollow(config)
        await scanCoordinator().runDue(config, undefined, runScan)
      } catch (error) {
        log('ERROR', `Scheduler error: ${errorMessage(error)}`)
      }
    })()
  }, SCHEDULER_TICK_MS)
}
