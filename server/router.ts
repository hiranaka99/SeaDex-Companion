import type { IncomingMessage, ServerResponse } from 'node:http'

export interface RouteContext {
  request: IncomingMessage
  response: ServerResponse
  url: URL
  params: string[]
}

export interface Route {
  method: string
  path: string | RegExp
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
  params: string[]
}

export interface RouteTable {
  match(method: string, path: string): RouteMatch | null
}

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

function routeKey(method: string, path: string): string {
  return `${method} ${path}`
}
