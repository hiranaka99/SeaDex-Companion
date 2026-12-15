import type { Release as FullRelease, ReleaseFiles, SeasonFiles, TitleFiles } from '../../shared/contracts.js'
import { errorMessage } from '../../shared/errors.js'
import { getTitleFiles } from './api.js'
import type { Release, ResultItem } from './types.js'

export type Loadable<T> = { state: 'loading' } | { state: 'failed'; error: string } | ({ state: 'ready' } & T)

export const LOADING: { state: 'loading' } = Object.freeze({ state: 'loading' })

export type TitleFilesState = Loadable<{ files: TitleFiles }>

export interface TitleFilesCache {
  setRevision(revision: string | undefined): void
  get(libraryKey: string): TitleFilesState | undefined
  load(libraryKey: string): void
  retry(libraryKey: string): void
  subscribe(listener: () => void): () => void
}

type Fetch = (libraryKey: string, signal: AbortSignal) => Promise<TitleFiles>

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

export const titleFiles = createTitleFilesCache((libraryKey, signal) => getTitleFiles(libraryKey, signal))

export const titleKeysOf = (seasons: readonly Pick<ResultItem, 'library_key'>[]): string[] => [
  ...new Set(seasons.flatMap(season => season.library_key ?? [])),
]

const manifestSeasons = new WeakMap<TitleFiles, Map<string, SeasonFiles>>()

export function seasonFilesOf(files: TitleFiles, key: string): SeasonFiles | undefined {
  let seasons = manifestSeasons.get(files)
  if (!seasons) manifestSeasons.set(files, (seasons = new Map(files.seasons.map(season => [season.key, season]))))
  return seasons.get(key)
}

const inspected = new WeakMap<Release, WeakMap<ReleaseFiles, FullRelease>>()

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
