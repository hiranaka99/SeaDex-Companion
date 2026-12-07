import type { IncomingMessage, ServerResponse } from 'node:http'

export interface RouteContext {
  request: IncomingMessage
  response: ServerResponse
  url: URL
  /** Capture groups of a pattern route. */
  params: string[]
}

export interface Route {
  method: string
  path: string | RegExp
  /** Public routes answer without a session; every other route requires one. */
  access: 'public' | 'session'
  handle(context: RouteContext): Promise<void> | void
}

export function route(
  method: string,
  path: string | RegExp,
  handle: Route['handle'],
  access: Route['access'] = 'session',
): Route {
  return { method, path, access, handle }
}

export interface RouteMatch {
  route: Route
  /** Capture groups of a pattern route. */
  params: string[]
}

export interface RouteTable {
  /** The first route registered for the method and path, with any pattern captures. */
  match(method: string, path: string): RouteMatch | null
}

/**
 * Indexes fixed paths by method and path, so only pattern routes are tried one by one. Where a fixed path and
 * a pattern both answer a request, the one registered first wins.
 */
export function routeTable(routes: Route[]): RouteTable {
  const fixed = new Map<string, { route: Route; order: number }>()
  const patterns: { route: Route; path: RegExp; order: number }[] = []
  routes.forEach((candidate, order) => {
    if (typeof candidate.path !== 'string') {
      patterns.push({ route: candidate, path: candidate.path, order })
      return
    }
    const fixedKey = routeKey(candidate.method, candidate.path)
    if (!fixed.has(fixedKey)) fixed.set(fixedKey, { route: candidate, order })
  })
  return {
    match(method, path) {
      const exact = fixed.get(routeKey(method, path))
      for (const candidate of patterns) {
        if (exact && candidate.order > exact.order) break
        if (candidate.route.method !== method) continue
        const match = candidate.path.exec(path)
        if (match) return { route: candidate.route, params: match.slice(1) }
      }
      return exact ? { route: exact.route, params: [] } : null
    },
  }
}

/** The key a fixed-path route is indexed under. */
function routeKey(method: string, path: string): string {
  return `${method} ${path}`
}
