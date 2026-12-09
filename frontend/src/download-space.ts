import { getDownloadSpace, type DownloadSpaceLocation } from './api.js'
import { statusStore, type StatusStore } from './status-store.js'
import type { Status } from './types.js'

/** How long a free-space answer is reused before the download clients are asked again. */
export const DOWNLOAD_SPACE_TTL_MS = 60_000

export interface DownloadSpaceCache {
  /** Free space for every download destination: the answer read within the last minute, or a fresh read. */
  read(): Promise<DownloadSpaceLocation[]>
  /** Drops the answer kept, including one still on its way, so the next read asks the clients again. */
  invalidate(): void
}

/** The clock, the status and the read of the free space a cache uses: the browser's, the tab's and the API's by default. */
export interface DownloadSpaceOptions {
  now?: () => number
  statuses?: Pick<StatusStore, 'observeStatus'>
  read?: typeof getDownloadSpace
}

/**
 * Free space the Library shows, read from the download clients at most once a minute rather than on every visit to the
 * Library. A saved configuration (`invalidate`) reads it again sooner, as do a completed scan and a download completed
 * or removed, which the cache sees in each status `statuses` hands it while the status is followed: a new `last_run`,
 * or a new finished revision in `active_downloads`. A download sent or changing phase on its way changes nothing.
 */
export function downloadSpaceCache({
  now = Date.now,
  statuses = statusStore,
  read: readSpace = getDownloadSpace,
}: DownloadSpaceOptions = {}): DownloadSpaceCache {
  let last: { at: number; answer: Promise<DownloadSpaceLocation[]> } | null = null
  /** The finished-downloads revision and the last scan the cache last saw in a status; undefined before the first. */
  let finished: string | undefined
  let lastRun: Status['last_run'] | undefined
  const invalidate = () => {
    last = null
  }
  statuses.observeStatus(status => {
    // A finished scan reads the free space again, whichever browser tab started it.
    if (lastRun !== undefined && status.last_run !== lastRun) invalidate()
    lastRun = status.last_run
    const active = status.active_downloads
    if (!active) return
    if (finished !== undefined && finished !== active.finished) invalidate()
    finished = active.finished
  })
  return {
    invalidate,
    read() {
      if (last && now() - last.at < DOWNLOAD_SPACE_TTL_MS) return last.answer
      const answer = readSpace().then(response => response.locations || [])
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

/** The Library's free space, shared by every visit, over the status this tab follows. */
export const downloadSpace = downloadSpaceCache()
