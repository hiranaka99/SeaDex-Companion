import { getDownloadSpace, type DownloadSpaceLocation } from './api.js'
import type { ActiveDownloads } from '../../shared/contracts.js'

/** How long a free-space answer is reused before the download clients are asked again. */
export const DOWNLOAD_SPACE_TTL_MS = 60_000

export interface DownloadSpaceCache {
  /** Free space for every download destination: the answer read within the last minute, or a fresh read. */
  read(): Promise<DownloadSpaceLocation[]>
  /** Drops the answer kept, including one still on its way, so the next read asks the clients again. */
  invalidate(): void
  /**
   * Takes the active-downloads summary a status poll reports. A new revision means a download was sent, changed phase
   * (completing among others) or was removed, so the free space kept may be out of date.
   */
  observeDownloads(active: ActiveDownloads | undefined): void
}

/**
 * Free space the Library shows, read from the download clients at most once a minute rather than on every visit to the
 * Library. A completed scan, a saved configuration and a change to the downloads read it again sooner.
 */
export function downloadSpaceCache(now: () => number = Date.now): DownloadSpaceCache {
  let last: { at: number; answer: Promise<DownloadSpaceLocation[]> } | null = null
  let revision: string | undefined
  const invalidate = () => {
    last = null
  }
  return {
    invalidate,
    observeDownloads(active) {
      if (!active) return
      if (revision !== undefined && revision !== active.revision) invalidate()
      revision = active.revision
    },
    read() {
      if (last && now() - last.at < DOWNLOAD_SPACE_TTL_MS) return last.answer
      const answer = getDownloadSpace().then(response => response.locations || [])
      const entry = { at: now(), answer }
      last = entry
      // A failed read is not kept, so the next visit asks again.
      answer.catch(() => {
        if (last === entry) last = null
      })
      return answer
    },
  }
}

const shared = downloadSpaceCache()
/** Free space for the Library, shared by every visit: see `downloadSpaceCache`. */
export const readDownloadSpace = () => shared.read()
/** A scan completed or the configuration was saved: the next Library visit reads free space again. */
export const invalidateDownloadSpace = () => shared.invalidate()
/** The active-downloads summary of a status poll; a new revision reads free space again on the next visit. */
export const observeDownloadSpace = (active: ActiveDownloads | undefined) => shared.observeDownloads(active)
