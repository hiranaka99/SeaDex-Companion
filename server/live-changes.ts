// The signal from the code that owns some live state to the event stream (`server/event-stream.ts`) that the state may
// have changed. It imports nothing, so the scan state, the results, the Usenet sweep and the scheduler can all signal
// without an import cycle; the stream reads the state itself when it hears of a change.

/**
 * What the event stream reports, each as an event of the same name: `status`, the whole status the status endpoint
 * answers; `download_job`, the latest download job as the job endpoint answers it; `downloads`, the progress of every
 * download as the downloads endpoint answers it. A new kind of event adds its name here.
 */
export type LiveTopic = 'status' | 'download_job' | 'downloads'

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
