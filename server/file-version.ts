import { statSync, type Stats } from 'node:fs'
import { stat } from 'node:fs/promises'

function versionOf(info: Stats | undefined): string {
  return info ? `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` : ''
}

export function fileVersion(file: string): string {
  try {
    return versionOf(statSync(file, { throwIfNoEntry: false }))
  } catch {
    return ''
  }
}

export async function fileVersionAsync(file: string): Promise<string> {
  return versionOf(await stat(file).catch(() => undefined))
}

export interface StampedFile<Value> {
  read: (file: string) => Value
  wrote: (file: string, value: Value, stamp?: string) => void
}

/** The value is shared between callers, who must not modify it. */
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
