import type { DownloadSelectionRef } from './download-contracts.js'

export const INFO_HASH_PATTERN = /^[0-9a-f]{40}$/

export function normalizeInfoHash(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null
}

export const isInfoHash = (value: unknown): value is string => normalizeInfoHash(value) !== null

/**
 * A release SeaDex lists without a public info hash (a private-tracker torrent) is identified by its
 * file list instead: `files:` plus the SHA-1 of its sorted file names and sizes. It is never a torrent hash.
 */
export const FILES_SOURCE_PATTERN = /^files:[0-9a-f]{40}$/

export function normalizeSourceId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const lower = value.toLowerCase()
  return INFO_HASH_PATTERN.test(lower) || FILES_SOURCE_PATTERN.test(lower) ? lower : null
}

export const rowKey = (ref: DownloadSelectionRef): string => `${ref.key}\u0000${ref.release}`

export const seasonTag = (season: number): string => `S${String(season).padStart(2, '0')}`

interface GroupedResult {
  instance?: string | null
  group_id?: number | null
  anilist_id?: number | null
  key?: string
  arr: string
  title: string
}

export function resultGroupKey(result: GroupedResult): number | string {
  const base = baseGroupKey(result)
  return result.instance ? `${result.instance}:${base}` : base
}

export function baseGroupKey(result: GroupedResult): number | string {
  if (result.group_id != null) return result.group_id
  if (result.anilist_id != null) return result.anilist_id
  const parts = String(result.key || '').split(':')
  return `${result.arr}:${parts.length >= 2 ? parts[1] : result.title}`
}

export const cardKey = (result: GroupedResult): string => String(resultGroupKey(result))
