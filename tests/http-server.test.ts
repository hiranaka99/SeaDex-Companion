import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Agent, request, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { after, before, test } from 'node:test'
import { closeServer, makeServer } from '../server/index.js'
import { route, routeTable, type Route } from '../server/router.js'

let server: Server
let port = 0

before(async () => {
  server = makeServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  port = (server.address() as AddressInfo).port
})

after(() => {
  if (server.listening) server.close()
})

/** The response, read to the end, and the connection it came on. */
function get(agent: Agent, path: string): Promise<{ response: IncomingMessage; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path, agent }, response => {
      const socket = response.socket
      response.resume()
      response.once('end', () => resolve({ response, socket }))
    })
    sent.once('error', reject)
    sent.end()
  })
}

test('idle connections stay open past the 10-second status poll', async () => {
  const agent = new Agent({ keepAlive: true })
  try {
    const { response } = await get(agent, '/healthz')
    assert.equal(response.headers.connection, 'keep-alive')
    assert.equal(response.headers['keep-alive'], 'timeout=65')
    assert.equal(server.keepAliveTimeout, 65_000)
    assert.equal(server.headersTimeout, 66_000)
  } finally {
    agent.destroy()
  }
})

test('shutdown does not wait for a client holding an idle keep-alive connection', async () => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const { socket } = await get(agent, '/healthz')
    assert.equal(socket.destroyed, false, 'the agent keeps the socket open between requests')
    let timer: NodeJS.Timeout | undefined
    const outcome = await Promise.race([
      new Promise<{ error?: Error }>(resolve => closeServer(server, error => resolve({ error }))),
      new Promise<'waiting'>(resolve => (timer = setTimeout(resolve, 2_000, 'waiting'))),
    ])
    clearTimeout(timer)
    assert.notEqual(outcome, 'waiting', 'shutdown should finish without waiting for the idle connection')
    assert.deepEqual(outcome, { error: undefined })
    if (!socket.destroyed) await once(socket, 'close')
  } finally {
    agent.destroy()
  }
})

test('shutdown finishes the request under way and then closes its connection at once', async () => {
  const running = makeServer()
  running.listen(0, '127.0.0.1')
  await once(running, 'listening')
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const body = JSON.stringify({ username: 'administrator', password: 'not the password' })
    // The body arrives only after shutdown began, so the request is still being handled when it does.
    const sent = request({
      host: '127.0.0.1',
      port: (running.address() as AddressInfo).port,
      path: '/api/auth/login',
      method: 'POST',
      agent,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    })
    sent.flushHeaders()
    await once(running, 'request')
    let timer: NodeJS.Timeout | undefined
    const closed = Promise.race([
      new Promise<{ error?: Error }>(resolve => closeServer(running, error => resolve({ error }))),
      new Promise<'waiting'>(resolve => (timer = setTimeout(resolve, 2_000, 'waiting'))),
    ])
    sent.end(body)
    const [response] = (await once(sent, 'response')) as [IncomingMessage]
    response.resume()
    await once(response, 'end')
    assert.ok(response.statusCode, 'the request under way is answered')
    assert.equal(response.headers.connection, 'close')
    const outcome = await closed
    clearTimeout(timer)
    assert.notEqual(outcome, 'waiting', 'shutdown should not wait out the keep-alive timeout')
    assert.deepEqual(outcome, { error: undefined })
  } finally {
    agent.destroy()
    if (running.listening) running.close()
  }
})

test('a request finds the first route registered for its method and path', () => {
  const names = new Map<Route, string>()
  const named = (name: string, method: string, path: string | RegExp) => {
    const registered = route(method, path, () => undefined)
    names.set(registered, name)
    return registered
  }
  const table = routeTable([
    named('status', 'GET', '/api/status'),
    named('first job', 'GET', /^\/api\/jobs\/([^/]+)$/),
    named('job list', 'GET', '/api/jobs/list'),
    named('save job', 'POST', '/api/jobs/list'),
    named('release', 'GET', /^\/api\/results\/(\d+)\/releases\/([^/]+)$/),
    named('settings', 'GET', '/api/settings'),
    named('settings pattern', 'GET', /^\/api\/settings$/),
  ])
  const found = (method: string, path: string) => {
    const match = table.match(method, path)
    return match && { name: names.get(match.route), params: match.params }
  }
  assert.deepEqual(found('GET', '/api/status'), { name: 'status', params: [] })
  assert.deepEqual(found('GET', '/api/results/42/releases/abc'), { name: 'release', params: ['42', 'abc'] })
  // A pattern registered before a fixed path still answers that path, and the other way round.
  assert.deepEqual(found('GET', '/api/jobs/list'), { name: 'first job', params: ['list'] })
  assert.deepEqual(found('GET', '/api/settings'), { name: 'settings', params: [] })
  assert.deepEqual(found('POST', '/api/jobs/list'), { name: 'save job', params: [] })
  assert.equal(found('DELETE', '/api/status'), null)
  assert.equal(found('GET', '/api/missing'), null)
})
