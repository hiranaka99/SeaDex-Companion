import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { controlDownload, getDownloadsBySeason, reloadDownloads, subscribeDownloads } from './download-store'
import type { DownloadEntry } from './download-entry'
import { createReleaseActions, type CardHost, type Notify, type ReleaseActionsPorts } from './release-actions'
import type { Config, GroupedCard } from './types'
import { observeUsenetAvailability } from './usenet-observation'
import { titleFiles } from './title-files'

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
  detailsOpen: boolean
  confirmRemove: (entry: DownloadEntry) => void
}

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
  const [open] = useState(() => () => void actions.dispatch({ type: 'sync', ...inputs.current, detailsOpen: true }))
  useLayoutEffect(() => {
    void actions.dispatch({ type: 'sync', group, config, detailsOpen })
  }, [actions, group, config, detailsOpen])
  useEffect(() => () => actions.dispose(), [actions])
  const view = useSyncExternalStore(actions.subscribe, actions.getSnapshot)
  return { view, dispatch: actions.dispatch, open }
}
