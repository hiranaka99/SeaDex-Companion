import { removeArrTags } from './arr-tags.js'
import { cachedJson } from './cached-json.js'
import {
  configRevision,
  credentialsProblem,
  integrationConfig,
  loadConfig,
  publicConfig,
  readOnlyConfig,
} from './config.js'
import { requireReadableCredentials, saveSettings, testSubmittedIntegration } from './config-service.js'
import { HttpError } from './http-error.js'
import { readJson, sendJson } from './http-response.js'
import { arrScopeOptions, isArrService } from './integration-tests.js'
import { LOG_LINES_KEPT, recentLog } from './logging.js'
import { route, type Route } from './router.js'
import { scanCoordinator } from './scan-coordinator.js'
import { downloadOperationRunning } from './download-operation.js'
import { endInstallHold, holdForInstall, installFailed, installFinished, requestRestart } from './lifecycle.js'
import { checkForUpdates, installUpdate, updateStatus } from './updates.js'
import { errorMessage } from '../shared/errors.js'
import { asRecord } from '../shared/guards.js'

const DEFAULT_LOG_LINES = 500

const publicSettings = cachedJson()
const logTail = cachedJson()

export const configRoutes: Route[] = [
  route('GET', '/api/config', ({ response }) =>
    publicSettings.send(response, configRevision(), () => publicConfig(loadConfig(), credentialsProblem())),
  ),
  route('POST', '/api/config', async ({ request, response }) =>
    sendJson(response, 200, publicConfig(saveSettings(await readJson(request)), credentialsProblem())),
  ),
  route('POST', '/api/config/test', async ({ request, response }) => {
    const data = await readJson(request)
    sendJson(response, 200, {
      ok: true,
      message: await testSubmittedIntegration(String(data.service || '').toLowerCase(), data.config),
    })
  }),
  route('POST', '/api/arr/options', async ({ request, response }) => {
    const data = await readJson(request)
    const service = String(data.service || '').toLowerCase()
    if (!isArrService(service)) throw new HttpError(400, 'Unknown Sonarr or Radarr instance')
    let options: Awaited<ReturnType<typeof arrScopeOptions>>
    try {
      options = await arrScopeOptions(integrationConfig(loadConfig(), service, asRecord(data.config)), service)
    } catch (error) {
      throw new HttpError(502, errorMessage(error), { ok: false })
    }
    sendJson(response, 200, { ok: true, ...options })
  }),
  route('POST', '/api/arr-tags/remove', async ({ response }) => {
    requireReadableCredentials()
    if (!(await scanCoordinator().idle()))
      throw new HttpError(409, 'Wait for the current scan to finish before removing status tags', { ok: false })
    const result = await removeArrTags(readOnlyConfig())
    const failed = Object.entries(result.errors)
    if (failed.length)
      throw new HttpError(502, failed.map(([name, message]) => `${name}: ${message}`).join('; '), {
        ok: false,
        removed: result.removed,
      })
    sendJson(response, 200, { ok: true, removed: result.removed })
  }),
  route('GET', '/api/update-check', async ({ response }) => sendJson(response, 200, await checkForUpdates())),
  route('GET', '/api/update/status', ({ response }) => sendJson(response, 200, updateStatus())),
  route('POST', '/api/update/install', async ({ response, url }) => {
    holdForInstall(url.searchParams.get('attempt')?.slice(0, 64))
    let version: string
    try {
      if (scanCoordinator().scanning()) throw new HttpError(409, 'Wait for the current scan to finish before updating')
      if (downloadOperationRunning())
        throw new HttpError(409, 'Wait for the current downloads to be sent or cancelled before updating')
      await scanCoordinator().postScanSettled()
      version = (await installUpdate()).version
    } catch (error) {
      installFailed(errorMessage(error))
      throw error
    }
    installFinished(version)
    // Not 'finish', which never comes once the browser or a proxy has dropped the connection.
    const restart = () => setTimeout(() => requestRestart() || endInstallHold(), 250)
    if (response.destroyed) restart()
    else response.once('close', restart)
    sendJson(response, 202, { ok: true, version, restarting: true })
  }),
  route('GET', '/api/logs', ({ response, url }) => {
    const requested = Number.parseInt(url.searchParams.get('lines') || String(DEFAULT_LOG_LINES), 10)
    const count = Math.max(1, Math.min(Number.isFinite(requested) ? requested : DEFAULT_LOG_LINES, LOG_LINES_KEPT))
    const recent = recentLog()
    logTail.send(response, `${recent.revision}|${count}`, () => {
      const lines = recent.lines.slice(-count)
      return { lines, total: lines.length, last_id: recent.lastId }
    })
  }),
]
