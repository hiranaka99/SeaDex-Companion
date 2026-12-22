import { deferred, deferredWhenOpen } from './deferred'
import type { TabId } from './types'

export const AuthPage = deferred(() => import('./components/AuthPage'), 'The sign-in screen')
export const HistoryTab = deferred(() => import('./components/HistoryTab'))
export const ConfigTab = deferred(() => import('./components/ConfigTab'))
export const LogTab = deferred(() => import('./components/LogTab'))
export const DEFERRED_PAGES: Partial<Record<TabId, { preload: () => void }>> = {
  history: HistoryTab,
  config: ConfigTab,
  log: LogTab,
}

export const UpgradePlan = deferredWhenOpen(() => import('./components/UpgradePlan'), 'The upgrade plan')
export const BulkCancelDialog = deferredWhenOpen(
  () => import('./components/BulkCancelDialog'),
  'The download cancellation review',
)
export const MappingDialog = deferredWhenOpen(() => import('./components/MappingDialog'), 'The AniList match search')
export const UpdateDialog = deferredWhenOpen(() => import('./components/UpdateDialog'), 'The update dialog')
export const DetailsSeason = deferred(() => import('./components/DetailsSeason'), 'Release details')

export function preloadLikelyParts() {
  for (const part of [HistoryTab, ConfigTab, LogTab, DetailsSeason, UpgradePlan, BulkCancelDialog, MappingDialog])
    part.preload()
}
