// The title file manifests the browser holds: each library title's complete file lists, which Release details inspect,
// fetched on demand and kept for the results revision the library shows. A new revision forgets them all, so a
// manifest is never shown with results it was not read with; the server's ETag then answers a title asked for again.

import type { TitleFiles } from '../../shared/contracts.js'
import { errorMessage } from '../../shared/errors.js'
import { getTitleFiles } from './api.js'

/** A title's manifest for the results shown: on its way, held, or failed. */
export type TitleFilesState =
  { state: 'loading' } | { state: 'ready'; files: TitleFiles } | { state: 'failed'; error: string }

export interface TitleFilesCache {
  /** The results revision the library shows. A different one forgets every manifest and stops every request. */
  setRevision(revision: string | undefined): void
  /** The title's manifest for the results shown; undefined until it is asked for. The same object until it changes. */
  get(libraryKey: string): TitleFilesState | undefined
  /** Asks for the title's manifest, unless it is held, on its way, or failed. */
  load(libraryKey: string): void
  /** Asks again for a manifest whose request failed. */
  retry(libraryKey: string): void
  subscribe(listener: () => void): () => void
}

type Fetch = (libraryKey: string, signal: AbortSignal) => Promise<TitleFiles>

/**
 * A manifest cache over `fetchFiles`. Each title is asked for at most once at a time per revision, and an answer that
 * arrives after the revision moved on is dropped.
 */
export function createTitleFilesCache(fetchFiles: Fetch): TitleFilesCache {
  let revision: string | undefined
  let states = new Map<string, TitleFilesState>()
  let requests = new Map<string, AbortController>()
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }

  const request = (libraryKey: string) => {
    const controller = new AbortController()
    const asked = states
    asked.set(libraryKey, { state: 'loading' })
    requests.set(libraryKey, controller)
    const settle = (state: TitleFilesState) => {
      if (controller.signal.aborted || states !== asked) return
      requests.delete(libraryKey)
      states.set(libraryKey, state)
      notify()
    }
    fetchFiles(libraryKey, controller.signal).then(
      files => settle({ state: 'ready', files }),
      (error: unknown) => settle({ state: 'failed', error: errorMessage(error) || 'Could not load the files' }),
    )
    notify()
  }

  return {
    setRevision(next) {
      if (next === revision) return
      revision = next
      for (const controller of requests.values()) controller.abort()
      requests = new Map()
      const hadAny = states.size > 0
      states = new Map()
      if (hadAny) notify()
    },
    get: libraryKey => states.get(libraryKey),
    load(libraryKey) {
      if (!states.has(libraryKey)) request(libraryKey)
    },
    retry(libraryKey) {
      if (states.get(libraryKey)?.state === 'failed') request(libraryKey)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}

/** The browser's manifests, kept for the results revision `useLibraryData` shows. */
export const titleFiles = createTitleFilesCache((libraryKey, signal) => getTitleFiles(libraryKey, signal))
