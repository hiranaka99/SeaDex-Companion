import { useLayoutEffect, useRef, useState, type DetailsHTMLAttributes, type ReactNode } from 'react'

interface Props extends Omit<DetailsHTMLAttributes<HTMLDetailsElement>, 'children'> {
  summary: ReactNode
  children: ReactNode
  /** Whether it starts open. Later changes are left to the reader, so a new reading never folds what they are in. */
  open?: boolean
  reveal?: string
}

export default function LazyDetails({ summary, children, reveal, open, onToggle, onClickCapture, ...rest }: Props) {
  const ref = useRef<HTMLDetailsElement>(null)
  const [startsOpen] = useState(Boolean(open))
  // Mounted before the browser paints the opened disclosure: a click on the summary, or Enter and Space on it, opens
  // it after the click listener runs, and the toggle event follows only later.
  const [opened, setOpened] = useState(startsOpen)

  useLayoutEffect(() => {
    if (!reveal || !ref.current) return
    ref.current.open = true
    setOpened(true)
  }, [reveal])

  return (
    <details
      ref={ref}
      open={startsOpen || undefined}
      onClickCapture={event => {
        if (!opened) setOpened(true)
        onClickCapture?.(event)
      }}
      onToggle={event => {
        if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true)
        onToggle?.(event)
      }}
      {...rest}
    >
      {summary}
      {opened && children}
    </details>
  )
}
