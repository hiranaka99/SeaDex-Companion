import { useCallback, useSyncExternalStore } from 'react'

/** The width below which the app shows its mobile header and bottom navigation instead of the sidebar. */
export const MOBILE_LAYOUT_MEDIA = '(width < 900px)'

/** Whether a media query matches now, updated live as the viewport or preference crosses it. */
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

/** Mobile-only and desktop-only chrome mount only at their own viewport size. */
export const useMobileLayout = () => useMediaQuery(MOBILE_LAYOUT_MEDIA)
