import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthError, isAuthenticated } from './auth.js'
import { authRoutes } from './auth-routes.js'
import { migrateConfig, readOnlyConfig } from './config.js'
import { configRoutes } from './config-routes.js'
import { downloadJobs } from './download-jobs.js'
import { downloadRoutes } from './download-routes.js'
import { downloadRecords } from './download-store.js'
import { eventHub, eventRoutes } from './event-stream.js'
import { HttpError } from './http-error.js'
import { clientAddress, sendJson } from './http-response.js'
import { LAUNCHER_ENV, READY_MESSAGE } from './launcher.js'
import { libraryRoutes } from './library-routes.js'
import { onRestartRequest } from './lifecycle.js'
import { log } from './logging.js'
import { anilistRuntime } from './anilist.js'
import { DATA_DIR, STATIC_DIR } from './paths.js'
import { committedResults } from './current-results.js'
import { routeTable } from './router.js'
import { scanRoutes } from './scan-routes.js'
import { shutDown } from './shutdown.js'
import { startScheduler } from './scheduler.js'
import { APP_VERSION, reportUpdateState } from './updates.js'
import { staticFiles } from './static-files.js'
import { startUsageReports } from './usage-report.js'
import { createUsenetRuntime, scheduleStartupSweep, usenetRuntime, type UsenetRuntime } from './usenet-runtime.js'
import { errorMessage } from '../shared/errors.js'

const routes = routeTable([
  ...scanRoutes,
  ...authRoutes,
  ...configRoutes,
  ...libraryRoutes,
  ...downloadRoutes,
  ...eventRoutes,
])
const frontend = staticFiles(STATIC_DIR)

const WEBHOOK_PATH = '/api/webhooks/'

/**
 * Another website can make a browser send this app a request, but not one that says JSON. Sonarr and Radarr send their
 * webhooks themselves, with credentials.
 */
const mayComeFromAnotherSite = (request: IncomingMessage, method: string, path: string): boolean =>
  method !== 'GET' &&
  method !== 'HEAD' &&
  path.startsWith('/api/') &&
  !path.startsWith(WEBHOOK_PATH) &&
  request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json'

async function handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const method = request.method || 'GET'
  const path = url.pathname
  if (mayComeFromAnotherSite(request, method, path))
    return sendJson(response, 415, { error: 'Requests that change something must be sent as application/json' })
  const match = routes.match(method, path)
  if (match?.route.access === 'public') return match.route.handle({ request, response, url, params: match.params })
  if (path.startsWith('/api/')) {
    if (!isAuthenticated(request)) return sendJson(response, 401, { error: 'Authentication required' })
    if (match) return match.route.handle({ request, response, url, params: match.params })
  } else if ((method === 'GET' || method === 'HEAD') && (await frontend.serve(path, response, method === 'HEAD')))
    return
  sendJson(response, 404, { error: 'Not found' })
}

function sendFailure(request: IncomingMessage, response: ServerResponse, url: URL, error: unknown): void {
  const message = errorMessage(error)
  const where = `${request.method || 'GET'} ${url.pathname}`
  const status = error instanceof HttpError ? error.status : 500
  if (error instanceof AuthError)
    log('WARNING', `Request rejected: ${where} → HTTP ${status} (client: ${clientAddress(request)}; ${message})`)
  else if (!(error instanceof HttpError))
    log('ERROR', `Request failed: ${where} (client: ${clientAddress(request)}; ${message})`)
  if (response.headersSent) response.end()
  else sendJson(response, status, { ...(error instanceof HttpError ? error.fields : {}), error: message })
}

export function makeServer() {
  migrateConfig()
  usenetRuntime().configChanged(undefined, readOnlyConfig())
  downloadJobs.restore()
  const options = { keepAliveTimeout: 65_000, headersTimeout: 66_000 }
  const answering = new Set<ServerResponse>()
  const server = createServer(options, (request, response) => {
    if (closing.has(server)) endConnectionAfter(server, response)
    else {
      answering.add(response)
      response.once('close', () => answering.delete(response))
    }
    let url: URL
    try {
      url = new URL(request.url || '/', 'http://localhost')
    } catch {
      sendJson(response, 400, { error: 'Invalid request URL' })
      return
    }
    void handle(request, response, url).catch((error: unknown) => sendFailure(request, response, url, error))
  })
  inFlight.set(server, answering)
  return server
}

const inFlight = new WeakMap<Server, Set<ServerResponse>>()
const closing = new WeakSet<Server>()

/** An event stream would never be sent in full, so it is ended at once. */
function endConnectionAfter(server: Server, response: ServerResponse): void {
  if (!response.headersSent) response.setHeader('Connection', 'close')
  response.once('finish', () => setImmediate(() => server.closeIdleConnections()))
  eventHub.end(response)
}

export function closeServer(server: Server, done: (error?: Error) => void): void {
  closing.add(server)
  for (const response of inFlight.get(server) ?? []) endConnectionAfter(server, response)
  server.close(done)
  server.closeIdleConnections()
}

export function flushState(usenet: Pick<UsenetRuntime, 'flush'>): boolean {
  try {
    downloadJobs.flush()
  } catch (error) {
    log('ERROR', `Download job progress could not be saved: ${errorMessage(error)}`)
  }
  try {
    anilistRuntime().flush()
  } catch (error) {
    log('ERROR', `AniList cache could not be saved: ${errorMessage(error)}`)
  }
  return usenet.flush()
}

function reportRestoredState(): void {
  const config = readOnlyConfig()
  const saved = committedResults().results.length
  log(
    'INFO',
    `Runtime state restored (saved results: ${saved}; owned acquisitions: ${downloadRecords().length}; auto-check: ${config.scan_schedule.enabled ? config.scan_schedule.mode : 'disabled'})`,
  )
  if (saved) scheduleStartupSweep()
}

function main(): void {
  const port = Number.parseInt(process.env.PORT || '8080', 10)
  const usenet = createUsenetRuntime({ sweep: true })
  const scheduler = startScheduler()
  const usageReports = startUsageReports()
  const server = makeServer()
  let shuttingDown = false
  // A restart exits with the launcher's restart code whatever else fails (`shutDown`), so the
  // launcher starts the newly installed version instead of stopping the container.
  const shutdown = (signal: string, restart = false) => {
    if (shuttingDown) return
    shuttingDown = true
    log('INFO', restart ? 'Restarting to apply an update' : `${signal} received; shutting down`)
    clearInterval(scheduler)
    usageReports.stop()
    usenet.shutdown()
    shutDown(
      {
        close: done => closeServer(server, done),
        flush: () => flushState(usenet),
        exit: code => process.exit(code),
      },
      restart,
    )
  }
  if (process.env[LAUNCHER_ENV] === '1') onRestartRequest(() => shutdown('restart', true))
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  server.listen(port, '0.0.0.0', () => {
    log(
      'INFO',
      `Server listening on 0.0.0.0:${port} (Node ${process.version}; data: ${DATA_DIR}; static: ${STATIC_DIR})`,
    )
    process.send?.({ type: READY_MESSAGE, version: APP_VERSION })
    void frontend.warm()
    try {
      reportRestoredState()
      reportUpdateState()
    } catch (error) {
      log('ERROR', `Runtime configuration could not be restored: ${errorMessage(error)}`)
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
