import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { allDownloadRecords, type OwnedDownloadRecord } from '../../server/download-store.js'
import type { DownloadProtocol } from '../../shared/download-contracts.js'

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

export const LEDGER_WRITE = 'owned_downloads.json.tmp'

/** Runs the hook before every write of a file whose path ends in the suffix; what it throws, the write throws. */
export async function onWritesOf<T>(suffix: string, hook: () => void, work: () => T | Promise<T>): Promise<T> {
  const write = fs.writeFileSync
  fs.writeFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(path).endsWith(suffix)) hook()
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

export async function countLedgerWrites<T>(work: () => T | Promise<T>): Promise<{ result: T; writes: number }> {
  let writes = 0
  const count = () => {
    writes += 1
  }
  const result = await onWritesOf(LEDGER_WRITE, count, work)
  return { result, writes }
}

export function withFailingLedgerWrites<T>(work: () => T | Promise<T>): Promise<T> {
  const fail = () => {
    throw new Error('ledger disk full')
  }
  return onWritesOf(LEDGER_WRITE, fail, work)
}
