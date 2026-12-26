import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { routeTable, type Route } from '../../server/router.js'

export async function callRoute(
  routes: Route[],
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  const sent = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const request = Readable.from(sent) as unknown as IncomingMessage
  request.method = method
  const answer = { status: 0, text: '' }
  const response = {
    req: { headers: {} },
    writeHead: (status: number) => {
      answer.status = status
    },
    end: (data?: Buffer) => {
      answer.text = data?.toString('utf8') ?? ''
    },
  } as unknown as ServerResponse
  const url = new URL(path, 'http://companion.test')
  const { route, params } = routeTable(routes).match(method, url.pathname)!
  await route.handle({ request, response, url, params })
  return answer
}
