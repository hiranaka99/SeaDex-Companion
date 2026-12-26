import { errorMessage } from '../shared/errors.js'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { fileVersion, type StampedFile } from './file-version.js'
import { log } from './logging.js'

export function readJson<T>(file: string, fallback: T, warning?: string): T {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch (error) {
    if (warning) log('WARNING', `${warning} (${errorMessage(error)}), using defaults`)
    return fallback
  }
}

export function loadStringSet(file: string, warning: string): Set<string> {
  const stored = readJson<unknown>(file, [], warning)
  if (!Array.isArray(stored)) {
    log('WARNING', `${warning} (expected a JSON array), using defaults`)
    return new Set()
  }
  return new Set(stored.filter((value): value is string => typeof value === 'string' && value !== ''))
}

const ensuredDirectories = new Set<string>()

function ensureDirectory(directory: string): void {
  if (ensuredDirectories.has(directory)) return
  mkdirSync(directory, { recursive: true })
  ensuredDirectories.add(directory)
}

async function ensureDirectoryOffLoop(directory: string): Promise<void> {
  if (ensuredDirectories.has(directory)) return
  await mkdir(directory, { recursive: true })
  ensuredDirectories.add(directory)
}

function directoryRemoved(error: unknown, directory: string): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' && ensuredDirectories.delete(directory)
}

function inDirectory<T>(file: string, write: () => T): T {
  const directory = resolve(dirname(file))
  ensureDirectory(directory)
  try {
    return write()
  } catch (error) {
    if (!directoryRemoved(error, directory)) throw error
    ensureDirectory(directory)
    return write()
  }
}

async function inDirectoryOffLoop<T>(file: string, write: () => Promise<T>): Promise<T> {
  const directory = resolve(dirname(file))
  await ensureDirectoryOffLoop(directory)
  try {
    return await write()
  } catch (error) {
    if (!directoryRemoved(error, directory)) throw error
    await ensureDirectoryOffLoop(directory)
    return await write()
  }
}

const synchronousWrites = new Map<string, number>()

function overtakeBackgroundWrites(file: string): void {
  const key = resolve(file)
  synchronousWrites.set(key, (synchronousWrites.get(key) ?? 0) + 1)
}

/**
 * For writes a crash right after the call must not lose. Overtakes every background write to `file` asked for before
 * it: none of them lands afterwards.
 */
export function writeJsonAtomic(file: string, value: unknown, pretty = false, mode?: number): void {
  overtakeBackgroundWrites(file)
  const temporary = `${file}.tmp`
  inDirectory(file, () => {
    writeFileSync(temporary, JSON.stringify(value, null, pretty ? 2 : undefined), { encoding: 'utf8', mode })
    if (mode !== undefined) chmodSync(temporary, mode)
    renameSync(temporary, file)
  })
}

/**
 * Never touches a file that is already there, and then returns false. A failed write removes the file it created, so
 * an empty one does not pass for the real one.
 */
export function createFileOnce(file: string, content: string | Buffer, mode: number): boolean {
  let created: number
  try {
    created = inDirectory(file, () => openSync(file, 'wx', mode))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    try {
      writeFileSync(created, content)
    } finally {
      closeSync(created)
    }
  } catch (error) {
    rmSync(file, { force: true })
    throw error
  }
  return true
}

const writeQueues = new Map<string, Promise<unknown>>()
let backgroundWrites = 0

/**
 * Writes to one file are serialized, through a temporary file renamed over it, so readers and a crash see the old file
 * or the new one. A write overtaken by a later `writeJsonAtomic` never lands over it. A failed write rejects and leaves
 * the previous file.
 */
export function writeJsonAtomicAsync(
  file: string,
  value: unknown,
  options: { pretty?: boolean; mode?: number } = {},
): Promise<string | null> {
  const key = resolve(file)
  const synchronousBefore = synchronousWrites.get(key) ?? 0
  const overtaken = () => (synchronousWrites.get(key) ?? 0) !== synchronousBefore
  const turn = (writeQueues.get(key) ?? Promise.resolve()).then(() =>
    writeInBackground(file, value, options, overtaken),
  )
  const settled = turn.then(
    () => undefined,
    () => undefined,
  )
  writeQueues.set(key, settled)
  void settled.then(() => {
    if (writeQueues.get(key) === settled) writeQueues.delete(key)
  })
  return turn
}

export async function settleJsonWrites(): Promise<void> {
  await Promise.all(writeQueues.values())
}

export async function changeStampedFile<Value, Result>(
  stamped: StampedFile<Value>,
  file: string,
  change: (current: Value) => { value?: Value; result: Result },
  options?: { pretty?: boolean; mode?: number },
): Promise<Result> {
  let outcome: { value?: Value; result: Result } | undefined
  const stamp = await writeJsonAtomicAsync(file, () => (outcome = change(stamped.read(file))).value, options)
  if (!outcome) throw new Error(`${file} was not read`)
  if (stamp !== null && outcome.value !== undefined) stamped.wrote(file, outcome.value, stamp)
  return outcome.result
}

async function writeInBackground(
  file: string,
  value: unknown,
  { pretty = false, mode }: { pretty?: boolean; mode?: number },
  overtaken: () => boolean,
): Promise<string | null> {
  const resolved: unknown = typeof value === 'function' ? (value as () => unknown)() : value
  if (resolved === undefined || overtaken()) return null
  const text = JSON.stringify(resolved, null, pretty ? 2 : undefined)
  const temporary = `${file}.${process.pid}.${++backgroundWrites}.tmp`
  const discard = () => rm(temporary, { force: true }).catch(() => undefined)
  try {
    await inDirectoryOffLoop(file, async () => {
      await writeFile(temporary, text, { encoding: 'utf8', mode })
      if (mode !== undefined) await chmod(temporary, mode)
    })
    if (overtaken()) {
      await discard()
      return null
    }
    renameSync(temporary, file)
    return fileVersion(file)
  } catch (error) {
    await discard()
    throw error
  }
}

export async function replaceFileOffLoop(file: string, text: string, current: () => boolean): Promise<boolean> {
  const temporary = `${file}.compact.tmp`
  const discard = () => rm(temporary, { force: true }).catch(() => undefined)
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
    await chmod(temporary, 0o600)
    if (!current()) {
      await discard()
      return false
    }
    renameSync(temporary, file)
    return true
  } catch (error) {
    await discard()
    throw error
  }
}

export function removeLeftoverFile(file: string): void {
  try {
    rmSync(file, { force: true })
  } catch (error) {
    log('WARNING', `${basename(file)} could not be removed: ${errorMessage(error)}`)
  }
}

const SAVE_DELAY_MS = 30_000
const SAVE_RETRY_MS = 60_000

/** A private file rewritten off the event loop at most every 30 seconds, and at once by `flush`. */
export class DelayedFile {
  private changes = 0
  private saved = 0
  private timer?: NodeJS.Timeout

  constructor(
    private readonly file: string,
    private readonly label: string,
    private readonly snapshot: () => unknown,
  ) {}

  changed(): void {
    this.changes++
    this.schedule(SAVE_DELAY_MS)
  }

  flush(): boolean {
    this.unschedule()
    if (this.saved === this.changes) return true
    try {
      writeJsonAtomic(this.file, this.snapshot(), false, 0o600)
    } catch (error) {
      this.failed(error)
      return false
    }
    this.saved = this.changes
    return true
  }

  /** Forgets what is not saved yet; a background write under way does not land. */
  cancel(): void {
    this.unschedule()
    this.saved = this.changes
    overtakeBackgroundWrites(this.file)
  }

  private async save(): Promise<void> {
    const { changes } = this
    if (changes === this.saved) return
    try {
      // Saved only once it has landed, so that a flush meanwhile still writes.
      const landed = await writeJsonAtomicAsync(this.file, this.snapshot(), { mode: 0o600 })
      if (landed !== null) this.saved = Math.max(this.saved, changes)
    } catch (error) {
      if (this.saved < changes) this.failed(error)
    }
  }

  private failed(error: unknown): void {
    log('ERROR', `${this.label} could not be persisted: ${errorMessage(error)}`)
    this.schedule(SAVE_RETRY_MS)
  }

  private schedule(delay: number): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.save()
    }, delay)
    this.timer.unref?.()
  }

  private unschedule(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
