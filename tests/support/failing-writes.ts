import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

export async function failingWrites(file: string, action: () => Promise<unknown>): Promise<void> {
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (to === file) throw new Error('The disk is full')
    rename(from, to)
  }
  syncBuiltinESMExports()
  try {
    await action()
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
}
