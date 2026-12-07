import { statSync, type Stats } from 'node:fs'
import { stat } from 'node:fs/promises'

function versionOf(info: Stats | undefined): string {
  return info ? `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` : ''
}

/**
 * Identifies one version of a file on disk: its identity, modification and change times and size, or empty when it
 * does not exist. A file replaced takes a new identity, and one written in place moves its times, its size or both.
 * A missing file costs no exception: optional files are asked about on every status poll.
 */
export function fileVersion(file: string): string {
  try {
    return versionOf(statSync(file, { throwIfNoEntry: false }))
  } catch {
    return ''
  }
}

/** `fileVersion`, read without blocking the event loop. */
export async function fileVersionAsync(file: string): Promise<string> {
  return versionOf(await stat(file).catch(() => undefined))
}

/** A file's parsed values, as `stampedFile` keeps them. */
export interface StampedFile<Value> {
  read: (file: string) => Value
  wrote: (file: string, value: Value, stamp?: string) => void
}

/**
 * A file's parsed value, kept per path until the file's version changes, so a reader that asks often parses it once.
 * The value is shared between callers, who must not modify it. `wrote` records what the app itself just wrote, so
 * the next read takes it without parsing the file back. A write that finished earlier passes the `fileVersion` it
 * left, so a file replaced since is still read again.
 */
export function stampedFile<Value>(parse: (file: string) => Value): StampedFile<Value> {
  const kept = new Map<string, { stamp: string; value: Value }>()
  return {
    read(file) {
      // Stamped before reading, so a file replaced during the read is read again next time.
      const stamp = fileVersion(file)
      const cached = kept.get(file)
      if (cached?.stamp === stamp) return cached.value
      const value = parse(file)
      kept.set(file, { stamp, value })
      return value
    },
    wrote(file, value, stamp = fileVersion(file)) {
      kept.set(file, { stamp, value })
    },
  }
}
