import { authenticateBasic } from './auth-routes.js'
import { findArrInstance, instanceSourceKey, parseLibraryKey } from '../shared/arr-instances.js'
import { libraryCredentialsProblem, loadConfig, readOnlyConfig } from './config.js'
import { requireReadableCredentials } from './config-service.js'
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
import { refuseDuringInstall } from './lifecycle.js'
import { errorMessage } from '../shared/errors.js'
import type { Status } from '../shared/contracts.js'
import type { Config, ScanScope } from './types.js'

let settingsFlag: { key: string; changed: boolean } | null = null
function settingsChangedSinceScan(): boolean {
  const key = `${resultsFileVersion()}:${currentGeneration()}`
  if (settingsFlag?.key !== key) {
    let changed = false
    try {
      if (libraryCredentialsProblem()) return false
      changed = resultSettingsChanged(readOnlyConfig(), loadResultSettings())
    } catch {
      /* an unreadable configuration is reported by its own endpoints */
    }
    settingsFlag = { key, changed }
  }
  return settingsFlag.changed
}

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
    scan_revision: scans.scan_revision,
    settings_changed: !scans.running && settingsChangedSinceScan(),
    webhook_scan: scans.webhook_scan,
    active_downloads: activeDownloads(),
    active_download_job_id: downloadJobs.activeId(),
  } satisfies Status
}

function titleScope(config: Config, libraryKey: string): ScanScope | null {
  if (!currentResults().results.some(result => result.library_key === libraryKey)) return null
  return libraryKeyScope(config, libraryKey)
}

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
        const instance = findArrInstance(params[1] ? loadConfig() : {}, params[1] || source)
        if (!instance || instance.kind !== source) throw new HttpError(404, 'Unknown instance')
        const event = arrWebhookEvent(source, data.eventType)
        if (event.kind === 'attention') {
          importFollowTimer().request()
          return sendJson(response, 202, { accepted: true, action: 'import_check' })
        }
        const itemId = source === 'sonarr' ? data.series?.id : data.movie?.id
        const libraryKey = `${instanceSourceKey(instance)}:item${itemId}`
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
      const { library_key: libraryKey } = await readJson(request)
      if (libraryKey !== undefined && (typeof libraryKey !== 'string' || !parseLibraryKey(libraryKey)))
        throw new HttpError(400, 'Invalid library key', { ok: false })
      refuseDuringInstall()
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
      requireReadableCredentials()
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
