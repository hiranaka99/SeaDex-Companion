import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs'
import { mkdir, open, rename, stat } from 'node:fs/promises'
import { LOG_DIR, LOG_FILE } from './paths.js'

export function timestamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Lines kept in memory for the Server log tab: as many as it can ask for. */
export const LOG_LINES_KEPT = 2000
/** A log file this large is rotated before the next line is written. */
const ROTATE_AT = 5 * 1024 * 1024
/** Rotated files kept beside the log: `app.log.1` (newest) to `app.log.3`. */
const ROTATED_FILES = 3
/** The most of a log file read back to seed the kept lines. */
const SEED_BYTES = 256 * 1024
/**
 * Opens the log for writes at a chosen offset: created when missing, never truncated, and not in append mode, which
 * would ignore the offset.
 */
const WRITE_AT = constants.O_WRONLY | constants.O_CREAT

/** Tells this process's log revisions from another's, so a tag from before a restart never matches. */
const PROCESS_ID = randomUUID()

/** A version of the log file: its identity (`null` when it does not exist) and its size in bytes. */
interface FileState {
  ino: number | null
  size: number
}

/** Lines handed to the writer together, and the offset it writes them at, once it has looked at the file. */
interface Batch {
  data: Buffer
  lines: number
  start: number | null
}

/**
 * The newest log lines, oldest first, holding at most twice `LOG_LINES_KEPT` before it is trimmed back. Once seeded
 * from disk, it holds what the log files hold followed by the lines not yet written to them.
 */
let kept: string[] = []
/** Moves with every line logged and every seed from disk. */
let sequence = 0
/**
 * The log sequence number of `kept[0]`; each later kept line's is one more than the line before it. Seeding numbers
 * the kept lines afresh from 1, under a new epoch.
 */
let firstNumber = 1
/** Counts the seeds, so line ids from before a seed name another epoch. */
let seeds = 0
/** Whether `kept` was seeded from the log files, which happens on the first read. */
let seeded = false
/** The log file as the app last saw it: what the writer left, or what a look found; `null` until either. */
let file: FileState | null = null
/** Whether the app found the log file other than it last saw it, so the next read seeds the kept lines again. */
let changedOutside = false
/** Whether the log directory was made by this process. */
let directoryReady = false
/** Lines logged and not yet handed to the writer. */
let queued: string[] = []
/** The batch the writer is writing. */
let writing: Batch | null = null
/** Whether the writer is running, and whether it is renaming the log files. */
let draining = false
let rotating = false
/** Moves each time the writer starts, so a look at the file it overlapped is ignored. */
let drains = 0
/** Whether a look at the log file is under way. */
let looking = false

const text = (lines: string[]): string => lines.map(line => `${line}\n`).join('')

function stateOf(found: { ino: number; size: number } | undefined): FileState {
  return { ino: found?.ino ?? null, size: found?.size ?? 0 }
}

/** Records the log file as found now, noting a change since the app last saw it. */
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
        // A rotated file not there yet is simply not moved.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
  } finally {
    rotating = false
  }
}

/**
 * Writes `batch` at the end of the log file, rotating the file first when it has reached 5 MiB. The batch is written
 * at the offset where the file ended, rather than appended, so writing it there again leaves the same bytes.
 */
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

/** Writes `batch`, and once more when the first attempt failed: the directory or file may have been removed. */
async function writeBatchOrRetry(batch: Batch): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await writeBatch(batch)
    } catch (error) {
      // The next batch, or attempt, makes the directory again.
      directoryReady = false
      batch.start = null
      if (attempt === 2) throw error
    }
  }
}

/** Writes queued lines to the log file, one batch at a time, until none is left. */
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

/**
 * Writes what the writer has not, synchronously, as the process exits: the batch under way and every queued line.
 * They go where the batch under way starts, so if its write still lands afterwards, it writes the same bytes there.
 */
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

/**
 * Seeds the kept lines from the log files: what they held before the writer's current batch, followed by the lines
 * not yet written. While the writer renames the files, the next read seeds instead.
 */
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

/**
 * The newest lines of the log file up to byte `end`, preceded by those of the newest rotated file when the log holds
 * fewer than the kept lines, as it does right after a rotation.
 */
function linesOnDisk(end: number): string[] {
  const lines = readLogTail(SEED_BYTES, end)
  if (lines.length >= LOG_LINES_KEPT) return lines
  return [...readLogTail(SEED_BYTES, Number.POSITIVE_INFINITY, `${LOG_FILE}.1`), ...lines]
}

/**
 * Looks at the log file without blocking the event loop, so a read after it seeds the kept lines again when the file
 * changed outside the app (replaced, truncated, removed or appended to). A look the writer overlapped is ignored: the
 * writer looks at the file itself.
 */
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

/**
 * The newest log lines (oldest first), the id of the newest (see `logLinesSince`), and a revision that changes whenever
 * they may have. Seeded from disk on the first read and after the log file changed outside the app; otherwise answered
 * from memory, touching no file.
 */
export function recentLog(): { revision: string; lines: readonly string[]; lastId: string } {
  if (!seeded || changedOutside) seed()
  else lookInBackground()
  return { revision: `${PROCESS_ID}|${sequence}|${kept.length}`, lines: kept, lastId: lineId(lastNumber()) }
}

/** One log line with its id, as a live log event carries it. */
export interface LogLine {
  id: string
  line: string
}

/**
 * The kept lines logged after the line `id` names, oldest first, or null when they are not all kept: the id is older
 * than the oldest kept line, from before a restart or a seed, or not a line id at all (null included). Seeds the kept
 * lines first, as a read does, so `lastId` names the newest line a read would answer with.
 */
export function logLinesSince(id: string | null): { lines: LogLine[] | null; lastId: string } {
  if (!seeded || changedOutside) seed()
  const last = lastNumber()
  const lastId = lineId(last)
  const cut = id?.lastIndexOf('.') ?? -1
  const after = cut < 0 ? Number.NaN : Number(id?.slice(cut + 1))
  if (id?.slice(0, cut) !== epoch() || !Number.isInteger(after) || after < firstNumber - 1 || after > last)
    return { lines: null, lastId }
  const lines = kept.slice(after - firstNumber + 1).map((line, index) => ({ id: lineId(after + 1 + index), line }))
  return { lines, lastId }
}

/** Calls `listener` with every line logged from now on, as it is logged; returns the function that stops it. */
export function onLogLine(listener: (line: LogLine) => void): () => void {
  lineListeners.add(listener)
  return () => void lineListeners.delete(listener)
}

const lineListeners = new Set<(line: LogLine) => void>()
/** Tells this process's line ids from another's; shorter than `PROCESS_ID`, since every live log event carries it. */
const PROCESS_TAG = randomUUID().slice(0, 8)
/** The kept lines' numbering: the process, and the seed that numbered them. */
const epoch = () => `${PROCESS_TAG}.${seeds}`
/**
 * The id of the kept line numbered `number`: its epoch and its log sequence number, as `<process>.<seed>.<number>`.
 * The id of the line before the first, number 0, stands for "no line yet".
 */
const lineId = (number: number) => `${epoch()}.${number}`
const lastNumber = () => firstNumber + kept.length - 1

/**
 * Reads only the tail of a log file (bounded by `limit` bytes, and ending at byte `end` when given) instead of the
 * whole file. A partial line at the head of the window is dropped so callers only ever see complete lines.
 */
export function readLogTail(limit = SEED_BYTES, end = Number.POSITIVE_INFINITY, logFile = LOG_FILE): string[] {
  try {
    const size = Math.min(statSync(logFile, { throwIfNoEntry: false })?.size ?? 0, end)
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
