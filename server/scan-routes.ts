import { authenticateBasic } from './auth-routes.js'
import { findArrInstance, instanceSourceKey, parseLibraryKey } from '../shared/arr-instances.js'
import { readOnlyConfig } from './config.js'
import { libraryKeyScope } from './library.js'
import { currentGeneration } from './config-generation.js'
import { HttpError } from './http-error.js'
import { readJson, sendEmpty, sendJson } from './http-response.js'
import { log } from './logging.js'
import {
  committedLastRun,
  currentResults,
  loadResultSettings,
  resultsFileVersion,
  resultsRevision,
} from './current-results.js'
import { route, type Route } from './router.js'
import { resultSettingsChanged, runScan } from './scan.js'
import { arrWebhookEvent } from './arr-webhook-events.js'
import { scanCoordinator, type ScanStarter } from './scan-coordinator.js'
import { importFollowTimer } from './scheduler.js'
import { usenetPrefetchProgress } from './usenet-prefetch.js'
import { activeDownloads } from './download-progress.js'
import { downloadJobs } from './download-jobs.js'
import { errorMessage } from '../shared/errors.js'
import type { Status } from '../shared/contracts.js'
import type { Config, ScanScope } from './types.js'

// Reading the saved results on every status poll would be wasteful; the answer only changes with the saved results
// or the settings. Ignore rules and reviewed release changes leave both alone, so they do not ask for it again.
let settingsFlag: { key: string; changed: boolean } | null = null
function settingsChangedSinceScan(): boolean {
  const key = `${resultsFileVersion()}:${currentGeneration()}`
  if (settingsFlag?.key !== key) {
    let changed = false
    try {
      changed = resultSettingsChanged(readOnlyConfig(), loadResultSettings())
    } catch {
      /* an unreadable configuration is reported by its own endpoints */
    }
    settingsFlag = { key, changed }
  }
  return settingsFlag.changed
}

/** What the status endpoint answers and every `status` event of the event stream carries. */
export function currentStatus(): Status {
  const scans = scanCoordinator().statusFields()
  return {
    running: scans.running,
    progress: scans.progress,
    total: scans.total,
    message: scans.message,
    error: scans.error,
    cancelled: scans.cancelled,
    trigger: scans.trigger,
    source_errors: scans.source_errors,
    last_run: committedLastRun(),
    next_check: scans.next_check,
    usenet_prefetch: usenetPrefetchProgress(),
    results_revision: resultsRevision(),
    settings_changed: !scans.running && settingsChangedSinceScan(),
    webhook_scan: scans.webhook_scan,
    // Read from memory, so the polling views learn of downloads and bulk jobs without asking the clients.
    active_downloads: activeDownloads(),
    active_download_job_id: downloadJobs.activeId(),
  } satisfies Status
}

/** The scan scope of the title a library key names, or null when no instance or saved result knows the title. */
function titleScope(config: Config, libraryKey: string): ScanScope | null {
  if (!currentResults().results.some(result => result.library_key === libraryKey)) return null
  return libraryKeyScope(config, libraryKey)
}

/** The scan routes; `start` runs the scan a manual scan request asks for. */
export function createScanRoutes(start: ScanStarter = runScan): Route[] {
  return [
    route('GET', '/healthz', ({ response }) => sendJson(response, 200, { status: 'ok' }), 'public'),
    route('HEAD', '/healthz', ({ response }) => sendEmpty(response, 200), 'public'),
    route(
      'POST',
      /^\/api\/webhooks\/(sonarr|radarr)(?:\/([a-z0-9]+))?$/,
      async ({ request, response, params }) => {
        const source = params[0] as 'sonarr' | 'radarr'
        await authenticateBasic(request)
        const data = await readJson(request)
        // An additional instance has its own webhook address, so its item IDs are never confused with another library's.
        const instance = findArrInstance(params[1] ? readOnlyConfig() : {}, params[1] || source)
        if (!instance || instance.kind !== source) throw new HttpError(404, 'Unknown instance')
        const event = arrWebhookEvent(source, data.eventType)
        if (event.kind === 'attention') {
          importFollowTimer().request()
          return sendJson(response, 202, { accepted: true, action: 'import_check' })
        }
        const itemId = source === 'sonarr' ? data.series?.id : data.movie?.id
        const libraryKey = `${instanceSourceKey(instance)}:item${itemId}`
        // Only import events depend on the results, and Sonarr sends one per imported file of every show.
        const known =
          event.kind === 'import' && currentResults().results.some(result => result.library_key === libraryKey)
        const queued = scanCoordinator().queueWebhook(event, itemId, undefined, {
          instanceId: instance.id,
          known,
        })
        if (!queued.accepted) return sendEmpty(response, 204)
        sendJson(response, 202, { accepted: true, action: 'scan_queued', due_at: queued.dueAt })
      },
      'public',
    ),
    route('GET', '/api/status', ({ response }) => sendJson(response, 200, currentStatus())),
    route('POST', '/api/scan', async ({ request, response }) => {
      // A library key scans that one title, as after a manual match fix; without one the whole library is scanned.
      const { library_key: libraryKey } = await readJson(request)
      if (libraryKey !== undefined && (typeof libraryKey !== 'string' || !parseLibraryKey(libraryKey)))
        throw new HttpError(400, 'Invalid library key', { ok: false })
      const scans = scanCoordinator()
      const alreadyRunning = () => {
        log('WARNING', 'Manual scan request ignored: a scan is already running')
        return new HttpError(409, 'Scan already running', { ok: false })
      }
      if (scans.scanning()) throw alreadyRunning()
      let config: Readonly<Config>
      try {
        config = readOnlyConfig()
      } catch (error) {
        log('ERROR', `Manual scan could not start: ${errorMessage(error)}`)
        throw new HttpError(500, errorMessage(error), { ok: false })
      }
      const scope = libraryKey === undefined ? {} : titleScope(config, libraryKey)
      if (!scope) throw new HttpError(404, 'Unknown library key', { ok: false })
      if (!scans.startManual(config, scope, start)) throw alreadyRunning()
      sendJson(response, 200, { ok: true })
    }),
    route('POST', '/api/scan/cancel', ({ response }) => {
      if (!scanCoordinator().cancel()) throw new HttpError(409, 'No scan is running', { ok: false })
      sendJson(response, 202, { ok: true })
    }),
  ]
}

export const scanRoutes: Route[] = createScanRoutes()
