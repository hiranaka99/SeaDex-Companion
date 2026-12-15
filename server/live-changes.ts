// Imports nothing at run time, so the scan coordinator, the results and the Usenet sweep can all signal without an
// import cycle.

import type { LiveTopic } from '../shared/contracts.js'

const listeners = new Map<LiveTopic, Set<() => void>>()

export function liveChanged(topic: LiveTopic): void {
  for (const listener of listeners.get(topic) ?? []) listener()
}

export function onLiveChange(topic: LiveTopic, listener: () => void): () => void {
  let registered = listeners.get(topic)
  if (!registered) listeners.set(topic, (registered = new Set()))
  registered.add(listener)
  return () => void registered.delete(listener)
}

export function liveChangeListenerCount(): number {
  let count = 0
  for (const registered of listeners.values()) count += registered.size
  return count
}
