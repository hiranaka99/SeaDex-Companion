import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'

/** The built server, running in a child process on its own port with its own `DATA_DIR`. */
export interface ServerProcess {
  baseUrl: string
  child: ChildProcessWithoutNullStreams
  stop(): Promise<void>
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

/** Starts `dist/server/index.js` and resolves once it listens. */
export async function startServer(env: Record<string, string>): Promise<ServerProcess> {
  const port = await availablePort()
  const child = spawn(process.execPath, ['dist/server/index.js'], {
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: 'pipe',
  })
  for (;;) {
    const [chunk] = (await once(child.stdout, 'data')) as [Buffer]
    if (chunk.toString('utf8').includes('Server listening on')) break
  }
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    child,
    async stop() {
      // A server stopped by a signal has no exit code, only the signal.
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      await once(child, 'exit')
    },
  }
}
