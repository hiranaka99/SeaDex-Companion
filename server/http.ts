import { errorMessage } from '../shared/errors.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import timers from 'node:timers/promises'
import { log } from './logging.js'

export const SEADEX = 'https://seadex.moe/api'
export const ANILIST = 'https://graphql.anilist.co'
export const scanRequests = new AsyncLocalStorage<AbortSignal>()
// Read through the module's default export at each call, so tests' mocked timers (`t.mock.timers`) reach it.
export const sleep = (milliseconds: number) =>
  timers.setTimeout(milliseconds, undefined, { signal: scanRequests.getStore() })

export function untilCancelled<T>(work: Promise<T>, signal = scanRequests.getStore()): Promise<T> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

export const httpStatus = (response: Response): string => `HTTP ${response.status}`
export const tooManyRequests = (response: Response): boolean => response.status === 429

export class ApiStatusError extends Error {
  readonly serverError: boolean
  constructor(response: Response, message = httpStatus(response)) {
    super(message)
    this.serverError = response.status === 500
  }
}

/** What `fetch` says of these addresses quotes them, and a webhook address or a password in one is a secret. */
export function requireUsableAddress(url: string): void {
  const address = URL.parse(url)
  if (!address) throw new Error('The configured address is not a valid URL')
  if (address.username || address.password)
    throw new Error('The configured address contains a user name or password, which is not supported')
}

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeout = 60_000): Promise<Response> {
  requireUsableAddress(url)
  const timeoutSignal = AbortSignal.timeout(timeout)
  const signals = [timeoutSignal, scanRequests.getStore(), init.signal].filter((signal): signal is AbortSignal =>
    Boolean(signal),
  )
  const signal = AbortSignal.any(signals)
  return fetch(url, { ...init, redirect: 'manual', signal })
}

type ApiRequest = [url: string, key?: string, init?: RequestInit, followSameOriginRedirects?: boolean]

interface ApiAnswer {
  data: unknown
  url: string
}

export async function api(...request: ApiRequest): Promise<unknown> {
  return (await apiRequest(request, false)).data
}

export async function apiResource(...request: ApiRequest): Promise<unknown> {
  return (await apiRequest(request, true)).data
}

export function apiFollowed(url: string, key: string): Promise<ApiAnswer> {
  return apiRequest([url, key, {}, true], false)
}

function addressForLog(value: string): string {
  const url = URL.parse(value)
  if (!url) return 'an address that is not a valid URL'
  url.username = ''
  url.password = ''
  return url.href
}

async function apiRequest(
  [url, key, init = {}, followSameOriginRedirects = false]: ApiRequest,
  missingIsNull: boolean,
): Promise<ApiAnswer> {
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
      return { data: null, url }
    }
    if (!response.ok) {
      // The body goes unread; cancelling it lets Undici return the keep-alive socket to its pool.
      await response.body?.cancel()
      throw new ApiStatusError(response)
    }
    return { data: await response.json(), url }
  } catch (error) {
    log('ERROR', `API request to ${addressForLog(url)} failed: ${errorMessage(error)}`)
    throw error
  }
}
