import { useLayoutEffect, useRef, useState, type DetailsHTMLAttributes, type ReactNode } from 'react'

interface Props extends Omit<DetailsHTMLAttributes<HTMLDetailsElement>, 'children'> {
  summary: ReactNode
  children: ReactNode
  reveal?: string
}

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
