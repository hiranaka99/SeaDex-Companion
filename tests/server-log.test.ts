import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { log } from '../server/logging.js'
import { LOG_FILE } from '../server/paths.js'
import { startServer, type ServerProcess } from './support/server-process.js'

const USERNAME = 'administrator'
const PASSWORD = 'correct horse battery staple'

/** The lines a log file holds, or none when it does not exist. */
function fileLines(file: string): string[] {
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  return text ? text.replace(/\n$/, '').split('\n') : []
}

/** Waits until `ready` holds, checking every few milliseconds for up to five seconds. */
async function eventually(ready: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await ready()) return
    await delay(10)
  }
  assert.fail(`Timed out waiting until ${what}`)
}

test('logging a line performs no synchronous filesystem call, and the line still reaches the log file', async () => {
  const calls: string[] = []
  const originals = new Map<string, unknown>()
  const table = fs as unknown as Record<string, unknown>
  for (const name of Object.keys(table)) {
    const original = table[name]
    if (!name.endsWith('Sync') || typeof original !== 'function') continue
    originals.set(name, original)
    table[name] = (...args: unknown[]) => {
      calls.push(name)
      return (original as (...values: unknown[]) => unknown)(...args)
    }
  }
  syncBuiltinESMExports()
  const marker = `No synchronous call ${Date.now()}`
  try {
    log('INFO', marker)
    log('WARNING', `${marker} again`)
  } finally {
    for (const [name, original] of originals) table[name] = original
    syncBuiltinESMExports()
  }
  assert.deepEqual(calls, [])
  await eventually(
    async () => (await readFile(LOG_FILE, 'utf8').catch(() => '')).includes(`${marker} again`),
    'the lines are on disk',
  )
})

/** A server on its own data directory, with an administrator signed in. */
interface LoggedServer {
  dataDir: string
  logFile: string
  server: ServerProcess
  session: string
}

const servers: LoggedServer[] = []

after(async () => {
  for (const { server, dataDir } of servers) {
    await server.stop()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

async function signIn(baseUrl: string, setup: boolean): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/${setup ? 'setup' : 'login'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  })
  assert.equal(response.status, setup ? 201 : 200)
  return (response.headers.get('set-cookie') || '').split(';', 1)[0]
}

/** Starts a server on `dataDir` (a new one when not given) and signs in, setting the account up on a new one. */
async function loggedServer(dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))): Promise<LoggedServer> {
  const fresh = !existsSync(join(dataDir, 'auth.json'))
  const server = await startServer({ DATA_DIR: dataDir })
  const started = { dataDir, logFile: join(dataDir, 'logs', 'app.log'), server, session: '' }
  servers.push(started)
  started.session = await signIn(server.baseUrl, fresh)
  return started
}

async function logs(
  { server, session }: LoggedServer,
  headers: Record<string, string> = {},
): Promise<{ status: number; tag: string; lines: string[] }> {
  const response = await fetch(`${server.baseUrl}/api/logs?lines=2000`, { headers: { Cookie: session, ...headers } })
  const tag = response.headers.get('etag') || ''
  if (response.status === 304) return { status: 304, tag, lines: [] }
  return { status: response.status, tag, lines: ((await response.json()) as { lines: string[] }).lines }
}

/** Waits until the log file's last line matches `pattern`. */
async function settled(logFile: string, pattern: RegExp): Promise<void> {
  await eventually(() => pattern.test(fileLines(logFile).at(-1) || ''), `the log file ends with ${pattern}`)
}

test('a repeated log poll gets 304 from memory, and a new line changes the tag', async () => {
  const app = await loggedServer()
  await settled(app.logFile, /Administrator account created/)
  const first = await logs(app)
  assert.equal(first.status, 200)
  assert.match(first.tag, /^W\/"[^"]+"$/)
  assert.deepEqual(first.lines, fileLines(app.logFile))

  // The same bytes scribbled over in place: the file keeps its identity and size, so only a disk read could see it.
  const original = readFileSync(app.logFile)
  writeFileSync(app.logFile, Buffer.alloc(original.length, 'x'), { flag: 'r+' })
  const repeated = await logs(app, { 'If-None-Match': first.tag })
  assert.equal(repeated.status, 304)
  assert.equal(repeated.tag, first.tag)
  assert.deepEqual((await logs(app)).lines, first.lines, 'The lines come from memory')
  writeFileSync(app.logFile, original, { flag: 'r+' })

  await signIn(app.server.baseUrl, false)
  const changed = await logs(app, { 'If-None-Match': first.tag })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.tag, first.tag)
  assert.match(changed.lines.at(-1) || '', /Login successful: administrator/)
})

test('the log read returns the lines the file holds, after an outside change and after a restart', async () => {
  const app = await loggedServer()
  await settled(app.logFile, /Administrator account created/)
  assert.deepEqual((await logs(app)).lines, fileLines(app.logFile))

  writeFileSync(app.logFile, 'replaced first\nreplaced second\n')
  assert.deepEqual((await logs(app)).lines, ['replaced first', 'replaced second'])
  await signIn(app.server.baseUrl, false)
  await settled(app.logFile, /Login successful/)
  assert.deepEqual((await logs(app)).lines, fileLines(app.logFile))
  assert.equal(fileLines(app.logFile)[0], 'replaced first')

  await app.server.stop()
  const restarted = await loggedServer(app.dataDir)
  await settled(restarted.logFile, /Login successful/)
  const lines = fileLines(restarted.logFile)
  assert.equal(lines[0], 'replaced first', 'Lines from before the restart are kept')
  assert.deepEqual((await logs(restarted)).lines, lines)
})

test('a log file of 5 MiB is rotated before the next line, keeping the rotated files', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  const logDir = join(dataDir, 'logs')
  mkdirSync(logDir)
  const logFile = join(logDir, 'app.log')
  const full = '2026-12-01 12:00:00 [INFO] filler line\n'.repeat(Math.ceil((5 * 1024 * 1024) / 39))
  writeFileSync(logFile, full)
  writeFileSync(`${logFile}.1`, 'rotated once\n')
  writeFileSync(`${logFile}.2`, 'rotated twice\n')
  const app = await loggedServer(dataDir)
  await settled(app.logFile, /Administrator account created/)
  assert.equal(readFileSync(`${logFile}.1`, 'utf8'), full)
  assert.equal(readFileSync(`${logFile}.2`, 'utf8'), 'rotated once\n')
  assert.equal(readFileSync(`${logFile}.3`, 'utf8'), 'rotated twice\n')
  const lines = fileLines(logFile)
  assert.ok(lines.some(line => line.includes('Server listening on')))
  assert.ok(!lines.some(line => line.includes('filler line')))
})

test(
  'lines logged just before a graceful shutdown are on disk after it',
  { skip: process.platform === 'win32' && 'Windows cannot send a process a signal it handles' },
  async () => {
    const app = await loggedServer()
    await signIn(app.server.baseUrl, false)
    await app.server.stop()
    const lines = fileLines(app.logFile)
    assert.ok(lines.some(line => line.includes('Login successful')))
    assert.ok(lines.some(line => line.includes('Server stopped')))
  },
)

test('lines logged just before the process exits are on disk after it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  try {
    const logging = pathToFileURL(join('dist', 'server', 'logging.js')).href
    const script = `import { log } from ${JSON.stringify(logging)}
for (let index = 0; index < 500; index += 1) log('INFO', 'line ' + index + ' ' + 'x'.repeat(200))
setImmediate(() => { for (let index = 500; index < 1000; index += 1) log('INFO', 'line ' + index); process.exit(0) })`
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, DATA_DIR: dataDir },
      stdio: 'ignore',
    })
    const [code] = (await once(child, 'exit')) as [number]
    assert.equal(code, 0)
    const numbers = fileLines(join(dataDir, 'logs', 'app.log')).map(line => Number(/line (\d+)/.exec(line)?.[1]))
    assert.deepEqual(
      numbers,
      Array.from({ length: 1000 }, (_, index) => index),
    )
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
