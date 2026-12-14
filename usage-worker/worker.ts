/**
 * The usage Worker's entry point. Cloudflare reads every export of this module as a handler, so it exports nothing
 * but the handlers; what they do is in `handler.ts`.
 */
import { handleRequest, prune, type Env } from './handler.js'

export default {
  fetch: (request: Request, env: Env): Promise<Response> => handleRequest(request, env),
  scheduled: (_controller: unknown, env: Env): Promise<void> => prune(env),
}
