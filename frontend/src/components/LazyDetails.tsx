import { useLayoutEffect, useRef, useState, type DetailsHTMLAttributes, type ReactNode } from 'react'

interface Props extends Omit<DetailsHTMLAttributes<HTMLDetailsElement>, 'children'> {
  /** The disclosure's `<summary>`, always rendered. */
  summary: ReactNode
  /** What the disclosure reveals, mounted the first time it opens and kept mounted from then on. */
  children: ReactNode
  /**
   * Opens the disclosure, as a click on its summary would, whenever it turns to a new non-empty value. Unlike `open`,
   * it never closes the disclosure when it empties again.
   */
  reveal?: string
}

/**
 * A native `<details>` whose contents mount only once it has been opened, so a collapsed disclosure costs its summary
 * alone. Its contents then stay mounted while it is collapsed, keeping their state. The native element keeps the
 * keyboard handling and the expanded state assistive technology reads.
 */
export default function LazyDetails({ summary, children, reveal, open, onToggle, onClickCapture, ...rest }: Props) {
  const ref = useRef<HTMLDetailsElement>(null)
  const [opened, setOpened] = useState(Boolean(open))
  // Mounted before the browser paints the opened disclosure: a click on the summary, or Enter and Space on it, opens
  // it after this listener runs, and the toggle event follows only later.
  const mounted = opened || Boolean(open)

  useLayoutEffect(() => {
    if (!reveal || !ref.current) return
    ref.current.open = true
    setOpened(true)
  }, [reveal])

  return (
    <details
      ref={ref}
      open={open}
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
      {mounted && children}
    </details>
  )
}
