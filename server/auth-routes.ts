import { isUtf8 } from 'node:buffer'
import type { IncomingMessage } from 'node:http'
import { resolve } from 'node:path'
import {
  AuthError,
  authState,
  expiredSessionCookie,
  login,
  logout,
  sessionCookie,
  setupAccount,
  updateAccount,
  verifyBasicCredentials,
} from './auth.js'
import { createAuthArtworkCache } from './auth-artwork.js'
import { clientAddress, readJson, sendJson, sendNotModified, tagMatches } from './http-response.js'
import { log } from './logging.js'
import { DATA_DIR } from './paths.js'
import { route, type Route, type RouteContext } from './router.js'

const authArtwork = createAuthArtworkCache(resolve(DATA_DIR, 'auth-artwork.json'))

export async function authenticateBasic(request: IncomingMessage): Promise<void> {
  const authorization = String(request.headers.authorization || '')
  const bytes = Buffer.from(authorization.startsWith('Basic ') ? authorization.slice(6) : '', 'base64')
  // Radarr and Sonarr 4 encode Basic credentials as ISO-8859-1, later Sonarr versions as UTF-8.
  const credentials = bytes.toString(isUtf8(bytes) ? 'utf8' : 'latin1')
  if (!credentials.includes(':')) throw new AuthError(401, 'SeaDex login credentials required')
  await verifyBasicCredentials(request, credentials)
}

function sendSession(
  { request, response }: RouteContext,
  status: number,
  session: { username: string; token: string },
): void {
  sendJson(
    response,
    status,
    { setup_required: false, authenticated: true, username: session.username },
    { 'Set-Cookie': sessionCookie(request, session.token) },
  )
}

export const authRoutes: Route[] = [
  route('GET', '/api/auth/status', ({ request, response }) => sendJson(response, 200, authState(request)), 'public'),
  route(
    'GET',
    '/api/auth/artwork',
    async ({ request, response }) => {
      const covers = await authArtwork.get()
      if (!covers.length) return sendJson(response, 200, { covers })
      const headers = { 'Cache-Control': 'public, max-age=3600', ETag: `W/"${authArtwork.updatedAt().toString(36)}"` }
      if (tagMatches(request.headers['if-none-match'], headers.ETag)) return sendNotModified(response, headers)
      sendJson(response, 200, { covers }, headers)
    },
    'public',
  ),
  route(
    'POST',
    '/api/auth/setup',
    async context => {
      const data = await readJson(context.request)
      const session = await setupAccount(context.request, data.username, data.password)
      log('INFO', `Administrator account created: ${session.username} (client: ${clientAddress(context.request)})`)
      sendSession(context, 201, session)
    },
    'public',
  ),
  route(
    'POST',
    '/api/auth/login',
    async context => {
      const data = await readJson(context.request)
      const session = await login(context.request, data.username, data.password)
      log('INFO', `Login successful: ${session.username} (client: ${clientAddress(context.request)})`)
      sendSession(context, 200, session)
    },
    'public',
  ),
  route(
    'POST',
    '/api/auth/logout',
    ({ request, response }) => {
      const username = authState(request).username
      logout(request)
      log('INFO', `Logout${username ? `: ${username}` : ''} (client: ${clientAddress(request)})`)
      sendJson(response, 200, { ok: true }, { 'Set-Cookie': expiredSessionCookie(request) })
    },
    'public',
  ),
  route('POST', '/api/auth/account', async context => {
    const data = await readJson(context.request)
    const session = await updateAccount(context.request, data.current_password, data.username, data.new_password)
    log(
      'INFO',
      `Administrator account updated: ${session.username}; all other sessions revoked (client: ${clientAddress(context.request)})`,
    )
    sendSession(context, 200, session)
  }),
]
