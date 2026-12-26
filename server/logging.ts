import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs'
import { mkdir, open, rename, stat } from 'node:fs/promises'
import { parseLogLineId, type LogLine } from '../shared/contracts.js'
import { LOG_DIR, LOG_FILE } from './paths.js'

export function timestamp(): string {
  const date = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export const LOG_LINES_KEPT = 2000
const ROTATE_AT = 5 * 1024 * 1024
const ROTATED_FILES = 3
const SEED_BYTES = 256 * 1024
const WRITE_AT = constants.O_WRONLY | constants.O_CREAT

const PROCESS_ID = randomUUID()

interface FileState {
  ino: number | null
  size: number
}

interface Batch {
  data: Buffer
  lines: number
  start: number | null
}

let kept: string[] = []
let sequence = 0
let firstNumber = 1
let seeds = 0
let seeded = false
let file: FileState | null = null
let changedOutside = false
let directoryReady = false
let queued: string[] = []
let writing: Batch | null = null
let draining = false
let rotating = false
let drains = 0
let looking = false

const text = (lines: string[]): string => lines.map(line => `${line}\n`).join('')

function stateOf(found: { ino: number; size: number } | undefined): FileState {
  return { ino: found?.ino ?? null, size: found?.size ?? 0 }
}

function found(state: FileState): void {
  if (file && (file.ino !== state.ino || file.size !== state.size)) changedOutside = true
  file = state
}

async function rotate(): Promise<void> {
  rotating = true
  try {
    for (let index = ROTATED_FILES; index >= 1; index -= 1) {
      const source = index === 1 ? LOG_FILE : `${LOG_FILE}.${index - 1}`
      await rename(source, `${LOG_FILE}.${index}`).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
  } finally {
    rotating = false
  }
}

async function writeBatch(batch: Batch): Promise<void> {
  if (!directoryReady) {
    await mkdir(LOG_DIR, { recursive: true })
    directoryReady = true
  }
  let handle = await open(LOG_FILE, WRITE_AT)
  try {
    let current = await handle.stat()
    found(stateOf(current))
    if (current.size >= ROTATE_AT) {
      await handle.close()
      await rotate()
      handle = await open(LOG_FILE, WRITE_AT)
      current = await handle.stat()
    }
    batch.start = current.size
    await handle.write(batch.data, 0, batch.data.length, batch.start)
    file = { ino: current.ino, size: batch.start + batch.data.length }
  } finally {
    await handle.close()
  }
}

async function writeBatchOrRetry(batch: Batch): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await writeBatch(batch)
    } catch (error) {
      directoryReady = false
      batch.start = null
      if (attempt === 2) throw error
    }
  }
}

async function drain(): Promise<void> {
  draining = true
  drains += 1
  try {
    while (queued.length) {
      const batch: Batch = { data: Buffer.from(text(queued), 'utf8'), lines: queued.length, start: null }
      queued = []
      writing = batch
      // Logging must never stop the application: the lines reached stdout.
      await writeBatchOrRetry(batch).catch(() => undefined)
      writing = null
    }
  } finally {
    draining = false
  }
}

function flushOnExit(): void {
  const rest = Buffer.concat([writing?.data ?? Buffer.alloc(0), Buffer.from(text(queued), 'utf8')])
  if (!rest.length) return
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    const descriptor = openSync(LOG_FILE, WRITE_AT)
    try {
      const start = writing?.start ?? fstatSync(descriptor).size
      for (let written = 0; written < rest.length;)
        written += writeSync(descriptor, rest, written, rest.length - written, start + written)
    } finally {
      closeSync(descriptor)
    }
    queued = []
    writing = null
  } catch {
    /* stdout already has the lines */
  }
}
process.on('exit', flushOnExit)

export function log(level: 'INFO' | 'WARNING' | 'ERROR', message: string): void {
  const line = `${timestamp()} [${level}] ${message}`
  sequence += 1
  kept.push(line)
  const id = lineId(firstNumber + kept.length - 1)
  if (kept.length > LOG_LINES_KEPT * 2) {
    firstNumber += kept.length - LOG_LINES_KEPT
    kept = kept.slice(-LOG_LINES_KEPT)
  }
  for (const listener of lineListeners) {
    try {
      listener({ id, line })
    } catch {
      /* a listener never stops logging */
    }
  }
  queued.push(line)
  if (!draining) void drain()
  if (level === 'ERROR') console.error(line)
  else if (level === 'WARNING') console.warn(line)
  else console.log(line)
}

function seed(): void {
  if (rotating) return
  const unwritten = queued.length + (writing?.lines ?? 0)
  const pending = kept.slice(Math.max(0, kept.length - unwritten))
  kept = [...linesOnDisk(writing?.start ?? Number.POSITIVE_INFINITY), ...pending].slice(-LOG_LINES_KEPT)
  sequence += 1
  seeds += 1
  firstNumber = 1
  seeded = true
  changedOutside = false
}

function linesOnDisk(end: number): string[] {
  const lines = readLogTail(SEED_BYTES, end)
  if (lines.length >= LOG_LINES_KEPT || readableSize(LOG_FILE, end) > SEED_BYTES) return lines
  return [...readLogTail(SEED_BYTES, Number.POSITIVE_INFINITY, `${LOG_FILE}.1`), ...lines]
}

function readableSize(logFile: string, end: number): number {
  try {
    return Math.min(statSync(logFile, { throwIfNoEntry: false })?.size ?? 0, end)
  } catch {
    return 0
  }
}

function lookInBackground(): void {
  if (looking || draining) return
  looking = true
  const since = drains
  void stat(LOG_FILE)
    .then(stateOf, () => stateOf(undefined))
    .then(state => {
      looking = false
      if (!draining && since === drains) found(state)
    })
}

export function recentLog(): { revision: string; lines: readonly string[]; lastId: string } {
  if (!seeded || changedOutside) seed()
  else lookInBackground()
  return { revision: `${PROCESS_ID}|${sequence}|${kept.length}`, lines: kept, lastId: lineId(lastNumber()) }
}

export function logLinesSince(id: string | null): { lines: LogLine[] | null; lastId: string } {
  if (!seeded || changedOutside) seed()
  const last = lastNumber()
  const lastId = lineId(last)
  const named = parseLogLineId(id)
  if (!named || named.epoch !== logEpoch() || named.number < firstNumber - 1 || named.number > last)
    return { lines: null, lastId }
  const after = named.number
  const lines = kept.slice(after - firstNumber + 1).map((line, index) => ({ id: lineId(after + 1 + index), line }))
  return { lines, lastId }
}

export function onLogLine(listener: (line: LogLine) => void): () => void {
  lineListeners.add(listener)
  return () => void lineListeners.delete(listener)
}

const lineListeners = new Set<(line: LogLine) => void>()
const PROCESS_TAG = randomUUID().slice(0, 8)
const logEpoch = () => `${PROCESS_TAG}.${seeds}`
const lineId = (number: number) => `${logEpoch()}.${number}`
const lastNumber = () => firstNumber + kept.length - 1

export function readLogTail(limit = SEED_BYTES, end = Number.POSITIVE_INFINITY, logFile = LOG_FILE): string[] {
  try {
    const size = readableSize(logFile, end)
    if (!size) return []
    const fd = openSync(logFile, 'r')
    try {
      const length = Math.min(limit, size)
      const buffer = Buffer.alloc(length)
      const offset = size - length
      const read = readSync(fd, buffer, 0, length, offset)
      const tail = buffer.subarray(0, read).toString('utf8')
      if (!tail) return []
      const lines = tail.split('\n')
      if (offset > 0) {
        const previous = Buffer.alloc(1)
        if (readSync(fd, previous, 0, 1, offset - 1) !== 1 || previous[0] !== 10) lines.shift()
      }
      if (lines.at(-1) === '') lines.pop()
      return lines
    } finally {
      closeSync(fd)
    }
  } catch {
    return []
  }
}
