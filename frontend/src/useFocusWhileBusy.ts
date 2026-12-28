import { useLayoutEffect, useRef } from 'react'

/**
 * Chrome drops the focus of a field that is disabled while a request runs. The returned function, called before that,
 * has the focus put back once the request is over, unless the person moved it meanwhile.
 */
export function useFocusWhileBusy(busy: boolean): () => void {
  const held = useRef<Element | null>(null)
  useLayoutEffect(() => {
    const element = held.current
    if (busy || !element) return
    held.current = null
    if (document.activeElement === document.body && element instanceof HTMLElement)
      element.focus({ preventScroll: true })
  }, [busy])
  return () => {
    held.current = document.activeElement
  }
}
