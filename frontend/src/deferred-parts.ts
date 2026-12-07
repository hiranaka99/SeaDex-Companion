import { deferred, deferredDialog } from './deferred'
import type { TabId } from './types'

/**
 * Everything the library's own script leaves out: the sign-in screen, the other pages and the dialogs. Each is fetched
 * when the user points at or focuses what opens it, in idle time once the library's results are in, or on first use.
 */
export const AuthPage = deferred(() => import('./components/AuthPage'), 'The sign-in screen')
export const HistoryTab = deferred(() => import('./components/HistoryTab'))
export const ConfigTab = deferred(() => import('./components/ConfigTab'))
export const LogTab = deferred(() => import('./components/LogTab'))
export const DEFERRED_PAGES: Partial<Record<TabId, { preload: () => void }>> = {
  history: HistoryTab,
  config: ConfigTab,
  log: LogTab,
}

export const BulkDownloadDialog = deferredDialog(
  () => import('./components/BulkDownloadDialog'),
  'The bulk download review',
)
export const BulkCancelDialog = deferredDialog(
  () => import('./components/BulkCancelDialog'),
  'The download cancellation review',
)
export const MappingDialog = deferredDialog(() => import('./components/MappingDialog'), 'The AniList match search')
export const UpdateDialog = deferredDialog(() => import('./components/UpdateDialog'), 'The update dialog')
/** A season's releases in a title's details, the bulk of the release details. */
export const DetailsSeason = deferred(() => import('./components/DetailsSeason'), 'Release details')

/**
 * What a signed-in visit is likely to open next, fetched in idle time after the library's results load. The update
 * dialog is left to its button, which only some visits show.
 */
export function preloadLikelyParts() {
  for (const part of [
    HistoryTab,
    ConfigTab,
    LogTab,
    DetailsSeason,
    BulkDownloadDialog,
    BulkCancelDialog,
    MappingDialog,
  ])
    part.preload()
}
