import { listeners } from './listeners.js'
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
 * "Updated …" line re-renders on every poll, never the app shell around it. Null before the first answer.
 */
let statusUpdatedAt: Date | null = null
const statusUpdatedAtReaders = listeners()

/** Records when a poll was answered; null forgets it, as when polling stops at sign-out. */
export function publishStatusUpdatedAt(answered: Date | null): void {
  statusUpdatedAt = answered
  statusUpdatedAtReaders.notify()
}

export const getStatusUpdatedAt = (): Date | null => statusUpdatedAt

export const subscribeStatusUpdatedAt = statusUpdatedAtReaders.subscribe
