import { useEffect, useState } from 'react'

const MINUTE_MS = 60_000

/** The time, renewed every minute, so ages on a page left open go on counting. */
export function useMinute(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE_MS)
    return () => window.clearInterval(timer)
  }, [])
  return now
}
