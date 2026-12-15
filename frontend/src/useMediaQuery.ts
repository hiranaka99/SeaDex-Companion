import { useCallback, useSyncExternalStore } from 'react'

export const MOBILE_LAYOUT_MEDIA = '(width < 900px)'

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const media = window.matchMedia(query)
      media.addEventListener('change', onChange)
      return () => media.removeEventListener('change', onChange)
    },
    [query],
  )
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches)
}

export const useMobileLayout = () => useMediaQuery(MOBILE_LAYOUT_MEDIA)
