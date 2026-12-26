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

interface RouteMatch {
  route: Route
  params: string[]
}

export interface RouteTable {
  match(method: string, path: string): RouteMatch | null
}

export function routeTable(routes: Route[]): RouteTable {
  return {
    match(method, path) {
      for (const candidate of routes) {
        if (candidate.method !== method) continue
        if (candidate.path === path) return { route: candidate, params: [] }
        const match = typeof candidate.path === 'string' ? null : candidate.path.exec(path)
        if (match) return { route: candidate, params: match.slice(1) }
      }
      return null
    },
  }
}
