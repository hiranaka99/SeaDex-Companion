// The title file manifests the browser holds: each library title's complete file lists, which Release details inspect,
// fetched on demand and kept for the results revision the library shows. A new revision forgets them all, so a
// manifest is never shown with results it was not read with; the server's ETag then answers a title asked for again.

import type { Release as FullRelease, ReleaseFiles, SeasonFiles, TitleFiles } from '../../shared/contracts.js'
import { errorMessage } from '../../shared/errors.js'
import { getTitleFiles } from './api.js'
import type { Release, ResultItem } from './types.js'

/** What waits on a title manifest: on its way, failed, or in with what was read from it. */
export type Loadable<T> = { state: 'loading' } | { state: 'failed'; error: string } | ({ state: 'ready' } & T)

/** The one loading state, so a view still waiting is the very object it was. */
export const LOADING: { state: 'loading' } = Object.freeze({ state: 'loading' })

/** A title's manifest for the results shown: on its way, held, or failed. */
export type TitleFilesState = Loadable<{ files: TitleFiles }>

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
    asked.set(libraryKey, LOADING)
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

/**
 * The library titles of these seasons, each once, whose manifests their Release details read. A result saved before
 * results named their library title has none: the library results name every file of its releases.
 */
export const titleKeysOf = (seasons: readonly Pick<ResultItem, 'library_key'>[]): string[] => [
  ...new Set(seasons.flatMap(season => season.library_key ?? [])),
]

/** A title manifest's seasons by result key, worked out once per manifest. */
const manifestSeasons = new WeakMap<TitleFiles, Map<string, SeasonFiles>>()

/** The manifest's file lists of a season result, by its key. */
export function seasonFilesOf(files: TitleFiles, key: string): SeasonFiles | undefined {
  let seasons = manifestSeasons.get(files)
  if (!seasons) manifestSeasons.set(files, (seasons = new Map(files.seasons.map(season => [season.key, season]))))
  return seasons.get(key)
}

/** Each release with the file lists of each manifest entry it was given, so it is the same object every time. */
const inspected = new WeakMap<Release, WeakMap<ReleaseFiles, FullRelease>>()

/**
 * The release as Release details inspect it: with the complete file lists its title manifest gives it, in place of
 * the summaries the library results carry.
 */
export function inspectedRelease(rel: Release, entry: ReleaseFiles): FullRelease {
  let byEntry = inspected.get(rel)
  if (!byEntry) inspected.set(rel, (byEntry = new WeakMap()))
  let found = byEntry.get(entry)
  if (!found) {
    found = {
      ...rel,
      selected_files: entry.selected_files,
      bundled_specials: entry.bundled_specials,
      torrent_files: entry.torrent_files,
      private_sources: entry.private_sources,
    }
    byEntry.set(entry, found)
  }
  return found
}
