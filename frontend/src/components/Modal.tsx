import { type ReactNode, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { cx } from '../styles'

interface Props {
  open: boolean
  labelledBy: string
  describedBy?: string
  busy?: boolean
  onClose: () => void
  ownBackdrop?: boolean
  className?: string
  children: ReactNode
}

export default function Modal({
  open,
  labelledBy,
  describedBy,
  busy = false,
  onClose,
  ownBackdrop = false,
  className,
  children,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.showModal()
    window.dispatchEvent(new Event('seadex:modal-change'))
    return () => {
      dialog.close()
      window.dispatchEvent(new Event('seadex:modal-change'))
      if (previous?.isConnected) previous.focus()
    }
  }, [open])
  if (!open) return null
  return createPortal(
    <dialog
      ref={ref}
      className={cx(
        'modal-shell fixed inset-0 grid h-dvh w-screen max-h-none max-w-none place-items-center border-0 px-4 py-6 text-ink',
        ownBackdrop ? 'bg-transparent' : 'bg-black/65 backdrop-blur-sm',
        className,
      )}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-busy={busy}
      onCancel={event => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      onClose={event => {
        const dialog = event.currentTarget
        // Chrome lets a page refuse Escape once and closes the dialog at the next, unless the person clicked meanwhile.
        if (busy && dialog.isConnected && !dialog.open) dialog.showModal()
      }}
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      {children}
    </dialog>,
    document.body,
  )
}
