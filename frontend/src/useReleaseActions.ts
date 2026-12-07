import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { controlDownload, getDownloadsBySeason, reloadDownloads, subscribeDownloads } from './download-store'
import type { DownloadEntry } from './download-entry'
import { createReleaseActions, type CardHost, type Notify, type ReleaseActionsPorts } from './release-actions'
import type { Config, GroupedCard } from './types'
import { observeUsenetAvailability } from './usenet-observation'
import { titleFiles } from './title-files'

/**
 * The browser's adapter of the release actions' ports: the api, the download store, Usenet observation and the title
 * file manifests.
 */
const browserPorts = (host: CardHost): ReleaseActionsPorts => ({
  review: { preflightDownload: api.preflightDownload, sendDownload: api.sendDownload },
  usenet: {
    revision: api.getUsenetAvailabilityRevision,
    subscribe: api.subscribeUsenetAvailability,
    observe: observeUsenetAvailability,
  },
  downloads: {
    bySeason: getDownloadsBySeason,
    subscribe: subscribeDownloads,
    control: controlDownload,
    reload: reloadDownloads,
  },
  files: titleFiles,
  host,
})

interface Options {
  notify: Notify
  /** Details are open: their sends, prompts and Usenet availability are live. */
  detailsOpen: boolean
  /** Opens the card's remove confirmation for a download. */
  confirmRemove: (entry: DownloadEntry) => void
}

/**
 * The card's release actions (`release-actions.ts`), bound to React: their snapshot, their `dispatch`, and `open`,
 * which the card calls as it opens Details so that their first render already shows them instead of an empty shell.
 */
export function useReleaseActions(group: GroupedCard, config: Config | null, options: Options) {
  const latest = useRef(options)
  latest.current = options
  const [actions] = useState(() =>
    createReleaseActions(
      browserPorts({
        notify: (message, tone) => latest.current.notify(message, tone),
        confirmRemove: entry => latest.current.confirmRemove(entry),
      }),
      { group, config },
    ),
  )
  const { detailsOpen } = options
  const inputs = useRef({ group, config })
  inputs.current = { group, config }
  // Stable, so the card's handlers that open Details stay stable. The layout effect then confirms the same state.
  const [open] = useState(() => () => void actions.dispatch({ type: 'sync', ...inputs.current, detailsOpen: true }))
  // Before paint, so a render never shows Details for inputs the store has not seen.
  useLayoutEffect(() => {
    void actions.dispatch({ type: 'sync', group, config, detailsOpen })
  }, [actions, group, config, detailsOpen])
  useEffect(() => () => actions.dispose(), [actions])
  const view = useSyncExternalStore(actions.subscribe, actions.getSnapshot)
  return { view, dispatch: actions.dispatch, open }
}
