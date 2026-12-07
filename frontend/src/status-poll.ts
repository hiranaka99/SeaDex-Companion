import type { Status } from './types.js'

/** Compares two JSON values, as a status poll delivers them, by content. */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const leftEntries = Object.entries(left).filter(([, value]) => value !== undefined)
  const rightEntries = Object.entries(right).filter(([, value]) => value !== undefined)
  if (leftEntries.length !== rightEntries.length) return false
  const rightValues = new Map(rightEntries)
  return leftEntries.every(([key, value]) => rightValues.has(key) && sameValue(value, rightValues.get(key)))
}

/**
 * The status to show after a poll: the one already shown when the poll reports nothing new, so an idle or
 * scanning poll that changed nothing re-renders nothing that reads it.
 */
export const keepUnchangedStatus = (shown: Status, polled: Status): Status =>
  sameValue(shown, polled) ? shown : polled

/**
 * When the server last answered a status poll. It lives apart from the status so that only the mobile
 * "Updated …" line re-renders on every poll, never the app shell around it.
 */
let statusUpdatedAt: Date | null = null
const statusUpdatedAtReaders = new Set<() => void>()

export function publishStatusUpdatedAt(answered: Date): void {
  statusUpdatedAt = answered
  for (const reader of statusUpdatedAtReaders) reader()
}

export const getStatusUpdatedAt = (): Date | null => statusUpdatedAt

export function subscribeStatusUpdatedAt(reader: () => void): () => void {
  statusUpdatedAtReaders.add(reader)
  return () => statusUpdatedAtReaders.delete(reader)
}
