import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { allDownloadRecords, type OwnedDownloadRecord } from '../../server/download-store.js'
import type { DownloadProtocol } from '../../shared/download-contracts.js'

// Ledger lookups the suite asserts with. Production resolves records by ID.
const active = (): OwnedDownloadRecord[] => allDownloadRecords().filter(record => !record.removed_at)

export function findAcquisitionRecord(sourceHash: string, protocol?: DownloadProtocol): OwnedDownloadRecord | null {
  const hash = sourceHash.toLowerCase()
  return active().find(record => record.source_hash === hash && (!protocol || record.protocol === protocol)) ?? null
}

export const findTorrentRecord = (sourceHash: string): OwnedDownloadRecord | null =>
  findAcquisitionRecord(sourceHash, 'torrent')

export function findSabnzbdRecord(nzoId: string): OwnedDownloadRecord | null {
  return active().find(record => record.client === 'sabnzbd' && record.native_id === nzoId) ?? null
}

/** Runs `work` and counts the atomic writes of the acquisition ledger file it made. */
export async function countLedgerWrites<T>(work: () => T | Promise<T>): Promise<{ result: T; writes: number }> {
  const write = fs.writeFileSync
  let writes = 0
  fs.writeFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(path).endsWith('owned_downloads.json.tmp')) writes++
    return Reflect.apply(write, fs, [path, ...args])
  }) as typeof fs.writeFileSync
  syncBuiltinESMExports()
  try {
    const result = await work()
    return { result, writes }
  } finally {
    fs.writeFileSync = write
    syncBuiltinESMExports()
  }
}

/** Runs `work` with every atomic write of the acquisition ledger file failing, as on a full disk. */
export async function withFailingLedgerWrites<T>(work: () => T | Promise<T>): Promise<T> {
  const write = fs.writeFileSync
  fs.writeFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(path).endsWith('owned_downloads.json.tmp')) throw new Error('ledger disk full')
    return Reflect.apply(write, fs, [path, ...args])
  }) as typeof fs.writeFileSync
  syncBuiltinESMExports()
  try {
    return await work()
  } finally {
    fs.writeFileSync = write
    syncBuiltinESMExports()
  }
}
