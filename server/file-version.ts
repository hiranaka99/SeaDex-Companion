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
