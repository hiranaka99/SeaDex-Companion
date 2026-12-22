import { seasonTag } from '../../../shared/ids.js'
import { useEffect, useRef, useState } from 'react'
import { formatBytes } from '../utils'
import { cx } from '../styles'
import Icon from './Icons'
import { getCancelableDownloads } from '../api'
import { refreshedCancelList, remainingCancelList, seedCancelList, type CancelList } from '../bulk-cancel-list'
import type { ResultItem } from '../types'
import { clientName, phaseLabel } from '../download-entry'
import Modal from './Modal'
import { bulkDialog } from './bulk-dialog-styles'

interface Props {
  open: boolean
  results: readonly ResultItem[]
  busy: boolean
  onConfirm: (record_ids: string[], deleteFiles: boolean) => void
  onClose: () => void
}

export default function BulkCancelDialog({ open, results, busy, onConfirm, onClose }: Props) {
  const [list, setList] = useState<CancelList>({ items: [], enabled: {}, known: false })
  const [unread, setUnread] = useState<'opened' | 'cancelled' | null>(null)
  const [error, setError] = useState('')
  const [reloads, setReloads] = useState(0)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)

  const [seededOpen, setSeededOpen] = useState(false)
  if (open !== seededOpen) {
    setSeededOpen(open)
    setUnread(open ? 'opened' : null)
    if (open) {
      setList(seedCancelList(results))
      setError('')
      setDeleteFiles(false)
    }
  }

  const [wasBusy, setWasBusy] = useState(busy)
  if (busy !== wasBusy) {
    setWasBusy(busy)
    setUnread(open && !busy ? 'cancelled' : null)
    setError('')
  }

  useEffect(() => {
    if (open) cancelRef.current?.focus()
  }, [open])

  useEffect(() => {
    if (!unread) return
    let active = true
    getCancelableDownloads()
      .then(data => {
        if (!active) return
        if (!data.ok) throw new Error(data.error || 'Could not load active downloads')
        setUnread(null)
        setError('')
        if (unread === 'opened') return setList(current => refreshedCancelList(current, data.items))
        const left = remainingCancelList(list, data.items)
        setList(left)
        if (!left.items.length) onClose()
      })
      .catch((caught: unknown) => {
        if (!active) return
        setError((caught instanceof Error && caught.message) || 'Could not load active downloads')
      })
    return () => {
      active = false
    }
  }, [unread, reloads])

  if (!open) return null

  const { items: downloads, enabled } = list
  const setEnabled = (next: (current: Record<string, boolean>) => Record<string, boolean>) =>
    setList(current => ({ ...current, enabled: next(current.enabled) }))
  const loading = !list.known && !error
  const locked = busy || unread === 'cancelled'
  const working = locked && !error
  const reload = () => {
    setError('')
    setReloads(count => count + 1)
  }

  const enabledItems = downloads.filter(item => enabled[item.record_id] !== false)
  const allChecked = downloads.length > 0 && enabledItems.length === downloads.length
  const removeFilesOffered = enabledItems.some(item => item.capabilities.remove_files)

  return (
    <Modal open={open} labelledBy="bulk-cancel-title" busy={busy} onClose={onClose}>
      <section className={cx(bulkDialog.shell, 'max-w-2xl')} aria-busy={working || loading}>
        <header className={bulkDialog.header}>
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-bad/12 text-bad">
            <Icon name="trash" size={19} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="bulk-cancel-title" className="m-0 text-lg font-extrabold">
              Cancel downloads
            </h2>
          </div>
          <button type="button" className={bulkDialog.closeButton} onClick={onClose} disabled={busy} aria-label="Close">
            <Icon name="close" size={18} />
          </button>
          <p className="m-0 basis-full text-sm text-muted">
            Remove incomplete or errored downloads tracked by SeaDex Companion. Files are kept unless you choose to
            delete them; manually added downloads are untouched.
          </p>
        </header>

        <div className={bulkDialog.body}>
          {error && (
            <div
              className="flex items-start gap-2 rounded-lg border border-bad/35 bg-bad/8 px-4 py-3 text-sm text-bad"
              role="alert"
            >
              <Icon name="alert" size={18} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1">{error}</span>
              <button
                type="button"
                className="touch-target shrink-0 cursor-pointer rounded-lg px-2 py-1 font-bold text-bad hover:bg-bad/10 hover:underline"
                onClick={reload}
              >
                Reload list
              </button>
            </div>
          )}
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted">
              <span className="size-4 animate-spin rounded-full border-2 border-bad/35 border-t-bad" />
              Loading active downloads…
            </div>
          ) : downloads.length > 0 ? (
            <>
              <div className="flex flex-wrap gap-2 text-xs font-bold">
                <button
                  type="button"
                  className={cx(
                    'touch-target cursor-pointer rounded-full border px-3 py-1.5 transition-colors',
                    allChecked
                      ? 'border-line-strong bg-panel text-ink hover:bg-canvas-soft hover:border-ink/25'
                      : 'border-bad/50 bg-bad/15 font-extrabold text-bad hover:bg-bad/25',
                  )}
                  disabled={locked}
                  title={allChecked ? 'Uncheck every active download' : 'Check every active download'}
                  onClick={() =>
                    setEnabled(() => Object.fromEntries(downloads.map(item => [item.record_id, !allChecked])))
                  }
                >
                  {allChecked ? 'Uncheck all' : 'Check all'}
                </button>
              </div>
              <div className="space-y-1.5">
                {downloads.map(item => {
                  const season =
                    item.season === null
                      ? item.part || 'Release'
                      : item.part
                        ? `${seasonTag(item.season)} · ${item.part}`
                        : seasonTag(item.season)
                  return (
                    <label
                      key={item.record_id}
                      className={cx(
                        bulkDialog.row,
                        'cursor-pointer',
                        enabled[item.record_id] !== false ? bulkDialog.rowSelected : bulkDialog.rowUnchecked,
                      )}
                    >
                      <input
                        type="checkbox"
                        disabled={locked}
                        className="size-3.5 shrink-0 accent-bad"
                        checked={enabled[item.record_id] !== false}
                        onChange={event =>
                          setEnabled(current => ({ ...current, [item.record_id]: event.target.checked }))
                        }
                      />
                      <span className="min-w-0 flex-1 font-semibold text-ink wrap-anywhere" title={item.title}>
                        {item.release_group || item.title}
                      </span>
                      <span className={bulkDialog.seasonBadge}>{season}</span>
                      <span className="shrink-0 rounded-md border border-line bg-panel-raised px-1.5 py-0.5 text-xs font-bold text-muted-dim">
                        {clientName(item.client)}
                      </span>
                      <span className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                        <span
                          className="min-w-0 basis-full text-muted wrap-anywhere"
                          title={item.associations.join(', ')}
                        >
                          {item.associations.join(', ') || item.title}
                        </span>
                        <span className="font-semibold text-ink">{formatBytes(item.size) || 'Unknown'}</span>
                        <span className="text-muted">{phaseLabel(item.phase)}</span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </>
          ) : error ? null : (
            <div className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted">
              <Icon name="check" size={26} className="text-good" />
              No active downloads to cancel.
            </div>
          )}

          {removeFilesOffered && downloads.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-bad/35 bg-bad/6 px-3.5 py-3 text-xs transition-colors hover:border-bad/55">
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-bad"
                checked={deleteFiles}
                onChange={event => setDeleteFiles(event.target.checked)}
                disabled={locked}
              />
              <span className="min-w-0">
                <span className={cx('block font-extrabold', deleteFiles ? 'text-bad' : 'text-ink')}>
                  Also delete the downloaded files
                </span>
                <span className="mt-0.5 block text-muted">
                  The partially downloaded files of the selected downloads will be removed from disk. This cannot be
                  undone.
                </span>
              </span>
            </label>
          )}
        </div>

        <footer className={bulkDialog.footer}>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            {enabledItems.length > 0 ? (
              <span>
                <span className="font-bold text-ink">{enabledItems.length}</span> download
                {enabledItems.length === 1 ? '' : 's'} will be removed
                {deleteFiles && removeFilesOffered
                  ? ' and their downloaded files will be deleted'
                  : ', downloaded files are kept'}
                .
              </span>
            ) : (
              <span>Nothing selected.</span>
            )}
          </span>
          <div className={bulkDialog.footerActions}>
            <button
              ref={cancelRef}
              type="button"
              className={bulkDialog.neutralButton}
              onClick={onClose}
              disabled={busy}
            >
              Keep
            </button>
            <button
              type="button"
              className={bulkDialog.removeButton}
              onClick={() =>
                onConfirm(
                  enabledItems.map(item => item.record_id),
                  deleteFiles && removeFilesOffered,
                )
              }
              disabled={locked || enabledItems.length === 0}
            >
              {working ? (
                <span className="size-4 animate-spin rounded-full border-2 border-bad/35 border-t-bad" />
              ) : (
                <Icon name="trash" size={17} />
              )}
              Remove {enabledItems.length || ''} download{enabledItems.length === 1 ? '' : 's'}
            </button>
          </div>
        </footer>
      </section>
    </Modal>
  )
}
