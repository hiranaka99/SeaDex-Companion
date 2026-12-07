import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { LOG_DIR, LOG_FILE } from './paths.js'

export function timestamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Lines kept in memory for the Server log tab: as many as it can ask for. */
export const LOG_LINES_KEPT = 2000
/** A log file this large is rotated before the next line is appended. */
const ROTATE_AT = 5 * 1024 * 1024
/** Rotated files kept beside the log: `app.log.1` (newest) to `app.log.3`. */
const ROTATED_FILES = 3
/** The most of the log file read back to seed the kept lines. */
const SEED_BYTES = 256 * 1024

/** Tells this process's log revisions from another's, so a tag from before a restart never matches. */
const PROCESS_ID = randomUUID()

/** The log file as the app last left it: its identity (`null` until known) and its size in bytes. */
interface FileState {
  ino: number | null
  size: number
}

/**
 * The newest log lines, oldest first, holding at most twice `LOG_LINES_KEPT` before it is trimmed back. Once seeded
 * from disk, it holds what the log file holds followed by the lines not yet written to it.
 */
let kept: string[] = []
/** Moves with every line logged and every reseed after the log file changed outside the app. */
let sequence = 0
/** Whether `kept` was seeded from the log file, which happens on the first read. */
let seeded = false
/** The log file as the app last left it, or `null` when the writer must look first. */
let file: FileState | null = null
/** Whether the log directory was made by this process. */
let directoryReady = false
/** Lines logged and not yet handed to the writer. */
let queued: string[] = []
/** The batch the writer is appending, and the file size it starts at once the append has begun. */
let writing: { data: string; lines: number; start: number | null } | null = null
/** Whether the writer is running. */
let draining = false

async function rotate(): Promise<void> {
  for (let index = ROTATED_FILES; index >= 1; index -= 1) {
    const source = index === 1 ? LOG_FILE : `${LOG_FILE}.${index - 1}`
    await rename(source, `${LOG_FILE}.${index}`).catch((error: unknown) => {
      // A rotated file not there yet is simply not moved.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
  }
}

async function appendBatch(data: string, batch: NonNullable<typeof writing>): Promise<void> {
  if (!directoryReady) {
    await mkdir(LOG_DIR, { recursive: true })
    directoryReady = true
  }
  if (!file) {
    const found = await stat(LOG_FILE).catch(() => null)
    file = { ino: found?.ino ?? null, size: found?.size ?? 0 }
  }
  if (file.size >= ROTATE_AT) {
    await rotate()
    file = { ino: null, size: 0 }
  }
  batch.start = file.size
  await appendFile(LOG_FILE, data, 'utf8')
  const ino = file.ino ?? (await stat(LOG_FILE)).ino
  file = { ino, size: file.size + Buffer.byteLength(data) }
}

/** Appends queued lines to the log file, one batch at a time, until none is left. */
async function drain(): Promise<void> {
  draining = true
  try {
    while (queued.length) {
      const lines = queued
      queued = []
      const data = lines.map(line => `${line}\n`).join('')
      const batch = { data, lines: lines.length, start: null }
      writing = batch
      try {
        await appendBatch(data, batch).catch(() => {
          // The directory or file may have been removed: look afresh and try once more.
          directoryReady = false
          file = null
          batch.start = null
          return appendBatch(data, batch)
        })
      } catch {
        // Logging must never stop the application: the lines reached stdout, and the next batch looks afresh.
        directoryReady = false
        file = null
      } finally {
        writing = null
      }
    }
  } finally {
    draining = false
  }
}

/**
 * Writes what the writer has not, synchronously, as the process exits: the rest of the batch being appended (the
 * file's size tells how much of it landed) and every queued line.
 */
function flushOnExit(): void {
  const parts: Buffer[] = []
  try {
    if (writing) {
      const data = Buffer.from(writing.data, 'utf8')
      const size = writing.start === null ? 0 : (statSync(LOG_FILE, { throwIfNoEntry: false })?.size ?? 0)
      const landed = writing.start === null ? 0 : Math.max(0, Math.min(size - writing.start, data.length))
      parts.push(data.subarray(landed))
    }
    if (queued.length) parts.push(Buffer.from(queued.map(line => `${line}\n`).join(''), 'utf8'))
    const rest = Buffer.concat(parts)
    if (!rest.length) return
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(LOG_FILE, rest)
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
  if (kept.length > LOG_LINES_KEPT * 2) kept = kept.slice(-LOG_LINES_KEPT)
  queued.push(line)
  if (!draining) void drain()
  if (level === 'ERROR') console.error(line)
  else if (level === 'WARNING') console.warn(line)
  else console.log(line)
}

/** Lines logged and not yet on disk: the batch being appended and the queued lines. */
const unwritten = (): number => queued.length + (writing?.lines ?? 0)

/**
 * Seeds the kept lines from the log file on the first read, and again when the file changed outside the app
 * (replaced, truncated, removed or appended to). While the writer is busy the file is not compared: it is between
 * two known states, and the next read looks.
 */
function syncWithFile(): void {
  if (draining) {
    if (seeded) return
    // Only what the file held before the writer's current batch, followed by the lines not yet written.
    const pending = kept.slice(kept.length - unwritten())
    kept = [...readLogTail(SEED_BYTES, file?.size), ...pending].slice(-LOG_LINES_KEPT)
    seeded = true
    return
  }
  const found = statSync(LOG_FILE, { throwIfNoEntry: false })
  const current: FileState = { ino: found?.ino ?? null, size: found?.size ?? 0 }
  if (seeded && file?.ino === current.ino && file.size === current.size) return
  kept = readLogTail(SEED_BYTES).slice(-LOG_LINES_KEPT)
  if (seeded) sequence += 1
  seeded = true
  file = current
}

/** The newest log lines (oldest first) and a revision that changes whenever they may have. */
export function recentLog(): { revision: string; lines: readonly string[] } {
  syncWithFile()
  return { revision: `${PROCESS_ID}|${sequence}|${kept.length}`, lines: kept }
}

/**
 * Reads only the tail of the log file (bounded by `limit` bytes, and ending at byte `end` when given) instead of the
 * whole file. A partial line at the head of the window is dropped so callers only ever see complete lines.
 */
export function readLogTail(limit = SEED_BYTES, end = Number.POSITIVE_INFINITY): string[] {
  try {
    const found = statSync(LOG_FILE, { throwIfNoEntry: false })
    const size = Math.min(found?.size ?? 0, end)
    if (!size) return []
    const fd = openSync(LOG_FILE, 'r')
    try {
      const length = Math.min(limit, size)
      const buffer = Buffer.alloc(length)
      const offset = size - length
      const read = readSync(fd, buffer, 0, length, offset)
      const text = buffer.subarray(0, read).toString('utf8')
      if (!text) return []
      const lines = text.split('\n')
      // A partial line can only appear at the head (we always stop at the window's end).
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
