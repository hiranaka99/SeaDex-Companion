import { statSync } from 'node:fs'

/** Identifies one version of a file on disk; empty when it does not exist. */
export function fileVersion(file: string): string {
  try {
    const stat = statSync(file)
    return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
  } catch {
    return ''
  }
}

/**
 * The stamp the results revision is built from: the file's identity, modification time and size, or empty when it
 * does not exist. A file written in place keeps its identity, so any write moves the time, the size or both.
 */
export function fileStamp(file: string): string {
  try {
    const stat = statSync(file)
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`
  } catch {
    return ''
  }
}

/**
 * A file's parsed value, kept per path until the file's stamp changes, so a reader that asks often parses it once.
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
      const stamp = fileStamp(file)
      const cached = kept.get(file)
      if (cached?.stamp === stamp) return cached.value
      const value = parse(file)
      kept.set(file, { stamp, value })
      return value
    },
    wrote(file, value) {
      kept.set(file, { stamp: fileStamp(file), value })
    },
  }
}
