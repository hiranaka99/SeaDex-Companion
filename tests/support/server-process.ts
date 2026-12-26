import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'

export interface ServerProcess {
  baseUrl: string
  child: ChildProcessWithoutNullStreams
  stop(): Promise<void>
}

/** Creates the test account, or signs in to it, and answers with the session cookie. */
export async function signIn(baseUrl: string, route: 'setup' | 'login' = 'setup'): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'administrator', password: 'correct horse battery staple' }),
  })
  assert.equal(response.status, route === 'setup' ? 201 : 200)
  const cookie = response.headers.get('set-cookie')
  assert.ok(cookie, 'signing in should start a session')
  return cookie.split(';', 1)[0]
}

async function availablePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  await once(server, 'close')
  if (!address || typeof address === 'string') throw new Error('Could not allocate test port')
  return address.port
}

export async function startServer(env: Record<string, string>, entry = 'dist/server/index.js'): Promise<ServerProcess> {
  const port = await availablePort()
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: 'pipe',
  })
  await new Promise<void>((resolve, reject) => {
    let output = ''
    const read = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (!output.includes('Server listening on')) return
      child.stdout.off('data', read)
      resolve()
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.once('error', reject)
    child.once('close', code =>
      reject(new Error(`The server stopped before it listened (exit code ${code}):\n${output}`)),
    )
  })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    child,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      await once(child, 'exit')
    },
  }
}
