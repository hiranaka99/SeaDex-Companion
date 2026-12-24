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
import { log, recentLog } from '../server/logging.js'
import { LOG_FILE } from '../server/paths.js'
import { startServer, type ServerProcess } from './support/server-process.js'

const USERNAME = 'administrator'
const PASSWORD = 'correct horse battery staple'

function fileLines(file: string): string[] {
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  return text ? text.replace(/\n$/, '').split('\n') : []
}

async function eventually(ready: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await ready()) return
    await delay(10)
  }
  assert.fail(`Timed out waiting until ${what}`)
}

async function synchronousCalls(run: () => unknown): Promise<string[]> {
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
  try {
    await run()
  } finally {
    for (const [name, original] of originals) table[name] = original
    syncBuiltinESMExports()
  }
  return calls
}

test('logging a line performs no synchronous filesystem call, and the line still reaches the log file', async () => {
  const marker = `No synchronous call ${Date.now()}`
  const calls = await synchronousCalls(() => {
    log('INFO', marker)
    log('WARNING', `${marker} again`)
  })
  assert.deepEqual(calls, [])
  await eventually(
    async () => (await readFile(LOG_FILE, 'utf8').catch(() => '')).includes(`${marker} again`),
    'the lines are on disk',
  )
})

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
  await eventually(
    async () => (await logs(app)).lines.join('\n') === 'replaced first\nreplaced second',
    'the log read answers with the replaced file',
  )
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

const LOGGING_MODULE = JSON.stringify(pathToFileURL(join('dist', 'server', 'logging.js')).href)

async function runScript(dataDir: string, script: string): Promise<{ code: number; output: string }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
  })
  // 'close', not 'exit': the child can exit before its last output has been read, and the script's last line is
  // what some tests assert on.
  const [code] = (await once(child, 'close')) as [number]
  return { code, output }
}

const lineNumbers = (file: string): number[] =>
  fileLines(file).flatMap(line => {
    const number = /\bline (\d+)$/.exec(line)?.[1]
    return number === undefined ? [] : [Number(number)]
  })

const upTo = (count: number, from = 0): number[] => Array.from({ length: count - from }, (_, index) => from + index)

test('lines logged just before the process exits are on disk after it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  try {
    const { code } = await runScript(
      dataDir,
      `import { log } from ${LOGGING_MODULE}
for (let index = 0; index < 500; index += 1) log('INFO', 'x'.repeat(200) + ' line ' + index)
setImmediate(() => { for (let index = 500; index < 1000; index += 1) log('INFO', 'line ' + index); process.exit(0) })`,
    )
    assert.equal(code, 0)
    assert.deepEqual(lineNumbers(join(dataDir, 'logs', 'app.log')), upTo(1000))
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the first log read while many lines wait to be written returns the newest lines', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  try {
    const { code, output } = await runScript(
      dataDir,
      `import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const { log, recentLog } = await import(${LOGGING_MODULE})
for (let index = 0; index < 3000; index += 1) log('INFO', 'line ' + index)
const file = join(process.env.DATA_DIR, 'logs', 'app.log')
while (!(await readFile(file, 'utf8').catch(() => '')).endsWith('line 2999\\n')) await delay(5)
await delay(20)
for (let index = 3000; index < 6500; index += 1) log('INFO', 'line ' + index)
process.stdout.write('READ ' + JSON.stringify(recentLog().lines) + '\\n')`,
    )
    assert.equal(code, 0)
    const lines = JSON.parse(/^READ (.*)$/m.exec(output)![1]) as string[]
    assert.deepEqual(
      lines.map(line => Number(/line (\d+)$/.exec(line)?.[1])),
      upTo(6500, 4500),
    )
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the first log read after the log was rotated also returns the lines from before the rotation', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  try {
    mkdirSync(join(dataDir, 'logs'))
    const filler = Array.from({ length: 140_000 }, (_, index) => `2026-12-01 12:00:00 [INFO] filler ${index}\n`)
    writeFileSync(join(dataDir, 'logs', 'app.log'), filler.join(''))
    const { code, output } = await runScript(
      dataDir,
      `import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const { log, recentLog } = await import(${LOGGING_MODULE})
for (let index = 0; index < 10; index += 1) log('INFO', 'line ' + index)
const file = join(process.env.DATA_DIR, 'logs', 'app.log')
while (!(await readFile(file, 'utf8').catch(() => '')).endsWith('line 9\\n')) await delay(5)
process.stdout.write('ROTATED ' + existsSync(file + '.1') + '\\n')
process.stdout.write('READ ' + JSON.stringify(recentLog().lines) + '\\n')`,
    )
    assert.equal(code, 0)
    assert.match(output, /^ROTATED true$/m)
    const lines = JSON.parse(/^READ (.*)$/m.exec(output)![1]) as string[]
    assert.equal(lines.length, 2000)
    assert.deepEqual(
      lines.slice(0, 1990),
      filler.slice(-1990).map(line => line.trimEnd()),
    )
    assert.deepEqual(
      lines.slice(-10).map(line => Number(/line (\d+)$/.exec(line)?.[1])),
      upTo(10),
    )
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the first log read of long lines after a rotation leaves no gap between the lines it returns', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  try {
    mkdirSync(join(dataDir, 'logs'))
    const lines = upTo(6000).map(index => `2026-12-01 12:00:00 [ERROR] ${'x'.repeat(150)} line ${index}\n`)
    writeFileSync(join(dataDir, 'logs', 'app.log.1'), lines.slice(0, 3000).join(''))
    writeFileSync(join(dataDir, 'logs', 'app.log'), lines.slice(3000).join(''))
    const { code, output } = await runScript(
      dataDir,
      `const { recentLog } = await import(${LOGGING_MODULE})
process.stdout.write('READ ' + JSON.stringify(recentLog().lines) + '\\n')`,
    )
    assert.equal(code, 0)
    const read = JSON.parse(/^READ (.*)$/m.exec(output)![1]) as string[]
    assert.ok(read.length > 1000)
    assert.deepEqual(
      read,
      lines.slice(-read.length).map(line => line.trimEnd()),
    )
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a log folder the app may not look into reads as an empty log', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  try {
    const { code, output } = await runScript(
      dataDir,
      `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { recentLog } = await import(${LOGGING_MODULE})
fs.statSync = () => {
  throw Object.assign(new Error('EACCES: permission denied, stat'), { code: 'EACCES' })
}
syncBuiltinESMExports()
process.stdout.write('READ ' + JSON.stringify(recentLog().lines) + '\\n')`,
    )
    assert.equal(code, 0, output)
    assert.match(output, /^READ \[\]$/m)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a log read while the writer is idle makes no synchronous filesystem call', async () => {
  const marker = `Idle read ${Date.now()}`
  log('INFO', marker)
  await eventually(
    async () => (await readFile(LOG_FILE, 'utf8').catch(() => '')).trimEnd().endsWith(marker),
    'the line is on disk',
  )
  for (let read = 0; read < 3; read += 1) {
    recentLog()
    await delay(20)
  }
  const calls = await synchronousCalls(() => recentLog())
  assert.deepEqual(calls, [])
  assert.equal(recentLog().lines.at(-1)?.endsWith(marker), true)
})

test('a write still under way when the process exits, landing after the exit flush, leaves every line once', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-server-log-'))
  try {
    // Every asynchronous write the writer starts is held back, then carried out after the exit flush, as a write
    // the thread pool finishes while the process ends would land. The count of late writes goes to a file: stdout
    // is a pipe, written asynchronously on POSIX, so a line printed while the process exits can be lost.
    const { code } = await runScript(
      dataDir,
      `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const late = []
const started = Promise.withResolvers()
const hold = write => { late.push(write); started.resolve(); return new Promise(() => {}) }
const promises = fs.promises
promises.appendFile = (file, data, options) => hold(() => fs.appendFileSync(file, data, options))
promises.writeFile = (file, data, options) => hold(() => fs.writeFileSync(file, data, options))
const probe = await promises.open(process.execPath, 'r')
const FileHandle = Object.getPrototypeOf(probe)
await probe.close()
FileHandle.write = function (buffer, offset, length, position) {
  const fd = this.fd
  return hold(() => fs.writeSync(fd, buffer, offset, length, position))
}
FileHandle.appendFile = FileHandle.writeFile = function (data) {
  const fd = this.fd
  return hold(() => fs.writeSync(fd, data))
}
syncBuiltinESMExports()
const { log } = await import(${LOGGING_MODULE})
process.on('exit', () => {
  for (const write of late) write()
  fs.writeFileSync(process.env.DATA_DIR + '/late-writes', String(late.length))
})
for (let index = 0; index < 500; index += 1) log('INFO', 'line ' + index)
await started.promise
for (let index = 500; index < 1000; index += 1) log('INFO', 'line ' + index)
process.exit(0)`,
    )
    assert.equal(code, 0)
    assert.ok(Number(readFileSync(join(dataDir, 'late-writes'), 'utf8')) > 0, 'A write was under way at exit')
    assert.deepEqual(lineNumbers(join(dataDir, 'logs', 'app.log')), upTo(1000))
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
