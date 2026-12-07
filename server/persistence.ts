import { errorMessage } from '../shared/errors.js'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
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

export function loadStringSet(
  file: string,
  warning: string,
  normalize: (value: unknown) => string | null = value => (typeof value === 'string' && value ? value : null),
): Set<string> {
  const stored = readJson<unknown>(file, [], warning)
  if (!Array.isArray(stored)) {
    log('WARNING', `${warning} (expected a JSON array), using defaults`)
    return new Set()
  }
  return new Set(stored.map(normalize).filter((value): value is string => value !== null))
}

/**
 * The parent directories this process already created or found, so a write does not ask the disk for them every
 * time. A directory removed meanwhile is created again by the write that misses it.
 */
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

/**
 * Whether `error` says a directory this process created or found has been removed since, so the write that failed
 * creates it again and tries once more.
 */
function directoryRemoved(error: unknown, directory: string): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' && ensuredDirectories.delete(directory)
}

/** Runs `write` in `file`'s directory, and once more after creating it again when it had been removed. */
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

/** `inDirectory`, without blocking the event loop on the disk. */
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

/**
 * Synchronous writes per file, so a background write asked for before one of them knows it was overtaken and does
 * not land over it.
 */
const synchronousWrites = new Map<string, number>()

/**
 * Replaces `file` with `value` as JSON before returning, through a temporary file renamed over it. For writes that
 * must be on disk before the caller goes on: shutdown flushes, and state a crash right after the call must not lose.
 * It overtakes every background write to `file` asked for before it: none of them lands afterwards.
 */
export function writeJsonAtomic(file: string, value: unknown, pretty = false, mode?: number): void {
  const key = resolve(file)
  synchronousWrites.set(key, (synchronousWrites.get(key) ?? 0) + 1)
  const temporary = `${file}.tmp`
  inDirectory(file, () => {
    writeFileSync(temporary, JSON.stringify(value, null, pretty ? 2 : undefined), { encoding: 'utf8', mode })
    if (mode !== undefined) chmodSync(temporary, mode)
    renameSync(temporary, file)
  })
}

/** Each file's background writes, chained so they land in the order they were asked for. Never rejects. */
const writeQueues = new Map<string, Promise<unknown>>()
/** Background writes this process started, for unique temporary file names. */
let backgroundWrites = 0

/**
 * Replaces `file` with `value` as JSON without blocking the event loop on the disk, for large files written in the
 * background or after an action. Writes to one file are serialized: each starts once the one asked for before it
 * settled, so the last one asked for is what the file holds. `value` may be a function, called once when the write's
 * turn comes, so it can build on what the writes before it left; returning undefined writes nothing.
 *
 * The JSON goes to a temporary file with a unique name beside `file`, which is renamed over it, so readers and a
 * crash see the previous file or the new one, never part of either. The rename is synchronous and made only when no
 * `writeJsonAtomic` of the same file came after this call, so a write overtaken by a shutdown flush never lands
 * over it. Resolves with the file's `fileVersion` right after the rename, before any later write can move it, or
 * with null when nothing was written. A failed write rejects, leaves the previous file as it was and no temporary
 * file behind, and does not stop the writes queued behind it.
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

/**
 * Resolves once every background write asked for so far has settled, as a graceful shutdown waits for. Writes asked
 * for after the call are not waited for, so writes that keep coming, as a running scan's can, never hold it up.
 */
export async function settleJsonWrites(): Promise<void> {
  await Promise.all(writeQueues.values())
}

/**
 * Changes a file whose parsed value `stamped` keeps, off the event loop, as the background writes before this one
 * left it: `change` answers the new value, or none to leave the file alone, and a result. Changes to one file are
 * applied one at a time, so two made at once never lose either, and a written value is what the next read returns
 * without parsing the file back. Resolves with `change`'s result; a failed write rejects and leaves the previous file.
 */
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

/**
 * Replaces `file` with `text` without blocking the event loop, as a periodic snapshot write does. The text goes to
 * `<file>.compact.tmp` (mode 0600), apart from the temporary file of `writeJsonAtomic`, which can run meanwhile.
 * It is renamed over `file` only when `current()` still says this snapshot may land, and synchronously, so no
 * synchronous write lands between that check and the rename. Resolves true once `file` is replaced, and false
 * when `current()` said no. A failed write rejects. The temporary file is never left behind.
 */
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
