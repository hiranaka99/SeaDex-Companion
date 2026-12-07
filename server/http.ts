import { errorMessage } from '../shared/errors.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import timers from 'node:timers/promises'
import { log } from './logging.js'
import { forgetSonarrApiRootOf } from './sonarr-api-roots.js'

export const SEADEX = 'https://seadex.moe/api'
export const ANILIST = 'https://graphql.anilist.co'
export const scanRequests = new AsyncLocalStorage<AbortSignal>()
// Read through the module's default export at each call, so tests' mocked timers (`t.mock.timers`) reach it.
export const sleep = (milliseconds: number) =>
  timers.setTimeout(milliseconds, undefined, { signal: scanRequests.getStore() })

/** An HTTP response's status, as errors name it: `HTTP 404`. */
export const httpStatus = (response: Response): string => `HTTP ${response.status}`

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeout = 60_000): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeout)
  const signals = [timeoutSignal, scanRequests.getStore(), init.signal].filter((signal): signal is AbortSignal =>
    Boolean(signal),
  )
  const signal = AbortSignal.any(signals)
  const response = await fetch(url, { ...init, redirect: 'manual', signal })
  // A Sonarr that no longer has the API version it advertised, as after an upgrade, is asked for it again.
  if (response.status === 404) forgetSonarrApiRootOf(url)
  return response
}

/** What an API read takes: its URL, the API key, the request, and whether redirects to the same origin are followed. */
type ApiRequest = [url: string, key?: string, init?: RequestInit, followSameOriginRedirects?: boolean]

export function api(...request: ApiRequest) {
  return apiRequest(request, false)
}

/**
 * Reads one API resource as `api` does, but answers `null` when the API says it does not exist (HTTP 404) rather
 * than failing, as a title deleted from Sonarr or Radarr does.
 */
export function apiResource(...request: ApiRequest) {
  return apiRequest(request, true)
}

async function apiRequest(
  [url, key, init = {}, followSameOriginRedirects = false]: ApiRequest,
  missingIsNull: boolean,
): Promise<unknown> {
  try {
    const headers = new Headers(init.headers)
    if (key) headers.set('X-Api-Key', key)
    const request = { ...init, headers }
    let response = await fetchWithTimeout(url, request)
    if (followSameOriginRedirects && (!init.method || init.method.toUpperCase() === 'GET')) {
      const origin = new URL(url).origin
      for (let hop = 0; hop < 5 && [301, 302, 303, 307, 308].includes(response.status); hop++) {
        const location = response.headers.get('Location')
        if (!location) break
        const target = new URL(location, url)
        // Never forward an API key to another origin or URL-supplied credentials.
        if (target.origin !== origin || target.username || target.password) break
        await response.body?.cancel()
        url = target.href
        response = await fetchWithTimeout(url, request)
      }
    }
    if (missingIsNull && response.status === 404) {
      await response.body?.cancel()
      return null
    }
    if (!response.ok) {
      log('ERROR', `API ${url} → HTTP ${response.status}`)
      throw new Error(`HTTP ${response.status}`)
    }
    return await response.json()
  } catch (error) {
    log('ERROR', `API request to ${url} failed: ${errorMessage(error)}`)
    throw error
  }
}
