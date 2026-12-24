import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

/** A full disk still creates a file, then refuses its content. */
export async function onFullDisk<T>(body: () => T | Promise<T>): Promise<T> {
  const write = fs.writeFileSync
  fs.writeFileSync = (file, _data, options) => {
    write(file, '', options)
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  }
  syncBuiltinESMExports()
  try {
    return await body()
  } finally {
    fs.writeFileSync = write
    syncBuiltinESMExports()
  }
}
