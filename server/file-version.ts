import { statSync } from 'node:fs'

/**
 * Identifies one version of a file on disk: its identity, modification and change times and size, or empty when it
 * does not exist. A file replaced takes a new identity, and one written in place moves its times, its size or both.
 * An absent file is the common case for optional files asked about on every status poll, so it costs no exception.
 */
export function fileVersion(file: string): string {
  try {
    const stat = statSync(file, { throwIfNoEntry: false })
    return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : ''
  } catch {
    return ''
  }
}

/**
 * A file's parsed value, kept per path until the file's version changes, so a reader that asks often parses it once.
 * The value is shared between callers, who must not modify it. `wrote` records what the app itself just wrote, so
 * the next read takes it without parsing the file back.
 */
export function stampedFile<Value>(parse: (file: string) => Value): {
  read: (file: string) => Value
  wrote: (file: string, value: Value) => void
} {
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
    wrote(file, value) {
      kept.set(file, { stamp: fileVersion(file), value })
    },
  }
}
