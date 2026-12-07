import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthError, isAuthenticated } from './auth.js'
import { authRoutes } from './auth-routes.js'
import { qbEndpointId } from './client-identity.js'
import { migrateConfig, readOnlyConfig } from './config.js'
import { configRoutes } from './config-routes.js'
import { downloadJobs } from './download-jobs.js'
import { downloadRoutes } from './download-routes.js'
import { downloadRecords, migrateOwnedDownloads } from './download-store.js'
import { HttpError } from './http-error.js'
import { clientAddress, sendJson } from './http-response.js'
import { LAUNCHER_ENV, READY_MESSAGE, RESTART_EXIT_CODE } from './launcher.js'
import { libraryRoutes } from './library-routes.js'
import { onRestartRequest } from './lifecycle.js'
import { log } from './logging.js'
import { settleJsonWrites } from './persistence.js'
import { anilistRuntime } from './anilist.js'
import { DATA_DIR, STATIC_DIR } from './paths.js'
import { committedResults } from './current-results.js'
import { routeTable } from './router.js'
import { scanRoutes } from './scan-routes.js'
import { startScheduler } from './scheduler.js'
import { APP_VERSION, reportUpdateState } from './updates.js'
import { staticFiles } from './static-files.js'
import { createUsenetRuntime, readLedger, usenetRuntime } from './usenet-runtime.js'
import { errorMessage } from '../shared/errors.js'

const routes = routeTable([...scanRoutes, ...authRoutes, ...configRoutes, ...libraryRoutes, ...downloadRoutes])
/** The built frontend, its directory resolved once at startup. */
const frontend = staticFiles(STATIC_DIR)

async function handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const method = request.method || 'GET'
  const path = url.pathname
  const match = routes.match(method, path)
  if (match?.route.access === 'public') return match.route.handle({ request, response, url, params: match.params })
  // Everything under /api needs a session, whether or not the path exists.
  if (path.startsWith('/api/')) {
    if (!isAuthenticated(request)) return sendJson(response, 401, { error: 'Authentication required' })
    if (match) return match.route.handle({ request, response, url, params: match.params })
  } else if ((method === 'GET' || method === 'HEAD') && (await frontend.serve(path, response, method === 'HEAD')))
    return
  sendJson(response, 404, { error: 'Not found' })
}

/** Turns a thrown error into the response; only failures the server did not choose are logged as errors. */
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
  const config = readOnlyConfig()
  // Cached observations and search results stored for other settings are dropped as the stores are read.
  usenetRuntime().configChanged(undefined, config)
  try {
    migrateOwnedDownloads(qbEndpointId(config))
  } catch (error) {
    log('ERROR', `Acquisition ledger migration deferred: ${errorMessage(error)}`)
  }
  downloadJobs.restore()
  // Idle connections outlive the 10-second status poll, so a click after a pause reuses its socket.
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

/** The responses each server made by `makeServer` has not finished yet. */
const inFlight = new WeakMap<Server, Set<ServerResponse>>()
/** Servers shutting down: every answer they still give ends its connection. */
const closing = new WeakSet<Server>()

/**
 * Ends the connection once `response` is sent, so a client does not hold it open for the keep-alive timeout. A
 * response not yet started says `Connection: close`; one already under way has its connection closed as soon as
 * it goes idle.
 */
function endConnectionAfter(server: Server, response: ServerResponse): void {
  if (!response.headersSent) response.setHeader('Connection', 'close')
  response.once('finish', () => setImmediate(() => server.closeIdleConnections()))
}

/**
 * Stops accepting connections and calls back once the requests under way have finished. Idle keep-alive
 * connections are closed at once, and each request under way ends its connection once answered, so a browser
 * holding one open does not delay a restart.
 */
export function closeServer(server: Server, done: (error?: Error) => void): void {
  closing.add(server)
  for (const response of inFlight.get(server) ?? []) endConnectionAfter(server, response)
  server.close(done)
  server.closeIdleConnections()
}

function reportRestoredState(): void {
  const config = readOnlyConfig()
  const saved = committedResults().results
  log(
    'INFO',
    `Runtime state restored (saved results: ${saved.length}; owned acquisitions: ${downloadRecords().length}; auto-check: ${config.scan_schedule.enabled ? config.scan_schedule.mode : 'disabled'})`,
  )
  // Delay the startup sweep so the first interactive lookups after boot own the providers.
  if (saved.length)
    setTimeout(() => usenetRuntime().resultsChanged(config, saved, readLedger(), 'startup'), 30_000).unref()
}

function main(): void {
  const port = Number.parseInt(process.env.PORT || '8080', 10)
  // Background sweeps run only in the real server.
  const usenet = createUsenetRuntime({ sweep: true })
  const scheduler = startScheduler()
  const server = makeServer()
  let shuttingDown = false
  // A restart exits with the launcher's restart code whatever else fails, so the
  // launcher starts the newly installed version instead of stopping the container.
  const shutdown = (signal: string, restart = false) => {
    if (shuttingDown) return
    shuttingDown = true
    log('INFO', restart ? 'Restarting to apply an update' : `${signal} received; shutting down`)
    clearInterval(scheduler)
    // No sweep starts more lookups while the server finishes the requests under way.
    usenet.shutdown()
    const deadline = setTimeout(() => {
      log('ERROR', 'Graceful shutdown timed out')
      process.exit(restart ? RESTART_EXIT_CODE : 1)
    }, 10_000)
    deadline.unref()
    const finish = async (error?: Error) => {
      if (error) log('ERROR', `Shutdown failed: ${error.message}`)
      else log('INFO', 'Server stopped')
      // Results, rules, release changes and history written in the background land before the process exits.
      await settleJsonWrites()
      clearTimeout(deadline)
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
      const usenetSaved = usenet.flush()
      process.exit(restart ? RESTART_EXIT_CODE : error || !usenetSaved ? 1 : 0)
    }
    closeServer(server, error => void finish(error))
  }
  if (process.env[LAUNCHER_ENV] === '1') onRestartRequest(() => shutdown('restart', true))
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  server.listen(port, '0.0.0.0', () => {
    log(
      'INFO',
      `Server listening on 0.0.0.0:${port} (Node ${process.version}; data: ${DATA_DIR}; static: ${STATIC_DIR})`,
    )
    // Tells the launcher this version started, so it is kept instead of rolled back.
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
