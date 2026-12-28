import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { seasonAnilistIds } from '../../shared/season-parts'
import ConfirmDialog from './components/ConfirmDialog'
import ErrorBoundary from './components/ErrorBoundary'
import TitleDetails from './components/TitleDetails'
import { useToast } from './components/Toast'
import { showChunkFailure } from './deferred'
import { DetailsSeason, MappingDialog } from './deferred-parts'
import { clientName, type DownloadEntry } from './download-entry'
import { groupReleaseChanges } from './release-changes'
import { titleFiles, titleKeysOf } from './title-files'
import type { Config, GroupedCard } from './types'
import { useReleaseActions } from './useReleaseActions'
import { useCloseCorrectionOnUnmount, useResultsEdits } from './useResultsEdits'

interface Options {
  active: boolean
  /** The caller shows the title's releases itself, so they are kept ready without the dialog. */
  inline?: boolean
  onClosed?: () => void
}

/** A title's release actions, with its Details dialog and the dialogs opened from there. */
export function useTitleDetails(group: GroupedCard, config: Config | null, { active, inline, onClosed }: Options) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [detailsVisible, setDetailsVisible] = useState(false)
  const [initialSeason, setInitialSeason] = useState<number | null>(null)
  const [removeTarget, setRemoveTarget] = useState<DownloadEntry | null>(null)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const closing = useRef(false)
  const openFrame = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const toast = useToast()
  const [correction, sendEdit] = useResultsEdits(edits =>
    edits.correction?.card === group.key ? edits.correction : null,
  )
  useCloseCorrectionOnUnmount(group.key)
  const unseenChanges = useMemo(() => groupReleaseChanges(group), [group.seasons])

  const {
    view,
    dispatch,
    open: openReleaseActions,
  } = useReleaseActions(group, config, {
    notify: toast.show,
    detailsOpen: inline ? active : detailsOpen && !closing.current,
    confirmRemove: entry => {
      setDeleteFiles(false)
      setRemoveTarget(entry)
    },
  })

  const openDetails = useCallback(
    (season: number | null) => {
      const open = () => {
        if (closing.current) return
        openReleaseActions()
        setInitialSeason(season)
        setDetailsVisible(false)
        setDetailsOpen(true)
      }
      if (DetailsSeason.isReady()) open()
      else DetailsSeason.ready().then(open, open)
    },
    [openReleaseActions],
  )

  useEffect(() => {
    if (active) return
    setDetailsOpen(false)
    setRemoveTarget(null)
  }, [active])

  useEffect(() => {
    return () => {
      if (openFrame.current !== null) window.cancelAnimationFrame(openFrame.current)
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    }
  }, [])

  const requestClose = () => {
    if (closing.current) return
    closing.current = true
    if (openFrame.current !== null) {
      window.cancelAnimationFrame(openFrame.current)
      openFrame.current = null
    }
    setDetailsVisible(false)
    closeTimer.current = window.setTimeout(() => {
      closing.current = false
      setDetailsOpen(false)
      onClosed?.()
    }, 220)
  }

  useEffect(() => {
    if (!detailsOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    openFrame.current = window.requestAnimationFrame(() => {
      setDetailsVisible(true)
      openFrame.current = null
    })
    if (initialSeason === null) closeRef.current?.focus()
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [detailsOpen])

  const preloadDetails = useCallback(() => {
    DetailsSeason.preload()
    for (const libraryKey of titleKeysOf(group.seasons)) titleFiles.load(libraryKey)
  }, [group.seasons])

  const dialogs = (
    <>
      <ErrorBoundary
        resetKey={detailsOpen}
        onError={error => {
          closing.current = false
          setDetailsVisible(false)
          setDetailsOpen(false)
          onClosed?.()
          if (!showChunkFailure(toast, error))
            toast.show(`Details for ${group.title} could not be shown. Try opening them again.`, 'error')
        }}
      >
        {detailsOpen && (
          <TitleDetails
            group={group}
            titleId={titleId}
            visible={detailsVisible}
            closeRef={closeRef}
            onClose={requestClose}
            summary={view.title}
            unseenChanges={unseenChanges}
            details={view.details}
            initialSeasonIndex={initialSeason}
            dispatch={dispatch}
          />
        )}
      </ErrorBoundary>
      {removeTarget && (
        <ConfirmDialog
          title={
            removeTarget.capabilities.stop_tracking
              ? 'Stop tracking this download?'
              : `Remove download from ${clientName(removeTarget.client)}?`
          }
          description={
            removeTarget.unbound
              ? `This download was sent to another ${clientName(removeTarget.client)} address. SeaDex Companion forgets it without changing anything in ${clientName(removeTarget.client)}, and you can send the release again. If ${clientName(removeTarget.client)} still runs at that address, the download stays there.`
              : removeTarget.capabilities.stop_tracking
                ? `${clientName(removeTarget.client)} never confirmed this download. SeaDex Companion forgets it without changing anything in ${clientName(removeTarget.client)}. Check ${clientName(removeTarget.client)} first: if the download is there, it keeps running and this release should not be sent again.`
                : `The download will be removed from ${clientName(removeTarget.client)}. Its downloaded files are kept unless you choose to delete them below.`
          }
          confirmLabel={
            removeTarget.capabilities.stop_tracking ? 'Stop tracking' : `Remove from ${clientName(removeTarget.client)}`
          }
          dangerous
          onConfirm={async () => {
            await dispatch({ type: 'remove', entry: removeTarget, deleteFiles })
          }}
          onClose={() => {
            setRemoveTarget(null)
            setDeleteFiles(false)
          }}
        >
          {removeTarget.capabilities.remove_files && (
            <label className="mb-5 flex cursor-pointer items-center gap-3 rounded-xl border border-bad/25 bg-bad/7 p-3 text-sm text-ink">
              <input
                type="checkbox"
                className="size-4 accent-bad"
                checked={deleteFiles}
                onChange={event => setDeleteFiles(event.target.checked)}
              />
              <span>
                <span className="block font-bold text-bad">Also delete downloaded files</span>
                <span className="mt-0.5 block text-xs text-muted">This cannot be undone.</span>
              </span>
            </label>
          )}
        </ConfirmDialog>
      )}
      {correction && (
        <MappingDialog
          open
          title={correction.result.title}
          season={correction.season ?? undefined}
          currentAniListId={correction.season ? correction.result.anilist_id : group.anilist_id}
          currentAniListIds={correction.season ? seasonAnilistIds(correction.result) : undefined}
          hasOverride={Boolean(
            correction.season ? correction.result.season_mapping_override : correction.result.mapping_override,
          )}
          onApply={anilistIds => sendEdit({ type: 'apply-match', anilistIds })}
          onClose={() => void sendEdit({ type: 'close-match' })}
        />
      )}
    </>
  )
  return { view, dispatch, titleId, unseenChanges, detailsOpen, open: openDetails, preload: preloadDetails, dialogs }
}
