import { getDownloadSpace, type DownloadSpaceLocation } from './api.js'
import { statusStore, type StatusStore } from './status-store.js'
import type { Status } from './types.js'

export const DOWNLOAD_SPACE_TTL_MS = 60_000

export interface DownloadSpaceCache {
  read(): Promise<DownloadSpaceLocation[]>
  invalidate(): void
}

export interface DownloadSpaceOptions {
  now?: () => number
  statuses?: Pick<StatusStore, 'observeStatus'>
  read?: typeof getDownloadSpace
}

export function downloadSpaceCache({
  now = Date.now,
  statuses = statusStore,
  read: readSpace = getDownloadSpace,
}: DownloadSpaceOptions = {}): DownloadSpaceCache {
  let last: { at: number; answer: Promise<DownloadSpaceLocation[]> } | null = null
  let finished: string | undefined
  let lastRun: Status['last_run'] | undefined
  const invalidate = () => {
    last = null
  }
  statuses.observeStatus(status => {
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
      answer.catch(() => {
        if (last === entry) last = null
      })
      return answer
    },
  }
}

export const downloadSpace = downloadSpaceCache()
