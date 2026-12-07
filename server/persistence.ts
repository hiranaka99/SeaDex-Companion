import { errorMessage } from '../shared/errors.js'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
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

export function writeJsonAtomic(file: string, value: unknown, pretty = false, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, pretty ? 2 : undefined), { encoding: 'utf8', mode })
  if (mode !== undefined) chmodSync(temporary, mode)
  renameSync(temporary, file)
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
