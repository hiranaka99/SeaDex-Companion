// The signal from the code that owns some live state to the event stream (`server/event-stream.ts`) that the state may
// have changed. It imports nothing at run time, so the scan state, the results, the Usenet sweep and the scheduler can all signal
// without an import cycle; the stream reads the state itself when it hears of a change.

import type { LiveTopic } from '../shared/contracts.js'

const listeners = new Map<LiveTopic, Set<() => void>>()

/** Tells whoever listens that `topic` may have changed. Cheap when nothing listens, so owners call it freely. */
export function liveChanged(topic: LiveTopic): void {
  for (const listener of listeners.get(topic) ?? []) listener()
}

/** Calls `listener` on every `liveChanged(topic)`; returns the function that stops it. */
export function onLiveChange(topic: LiveTopic, listener: () => void): () => void {
  let registered = listeners.get(topic)
  if (!registered) listeners.set(topic, (registered = new Set()))
  registered.add(listener)
  return () => void registered.delete(listener)
}

/** How many listeners are registered, over every topic; the test leak guard checks that a test leaves none behind. */
export function liveChangeListenerCount(): number {
  let count = 0
  for (const registered of listeners.values()) count += registered.size
  return count
}
