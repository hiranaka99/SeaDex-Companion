import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import * as api from './api'
import { createResultsEdits, type ChangeResults, type ResultsEdits, type ResultsEditsSnapshot } from './results-edits'
import type { useToast } from './components/Toast'

interface LibraryHost {
  changeResults: ChangeResults
  toast: ReturnType<typeof useToast>
  rescan: (libraryKey: string) => Promise<boolean>
  focusFallback: RefObject<HTMLElement | null>
}

export const ResultsEditsContext = createContext<ResultsEdits | null>(null)

export function useLibraryResultsEdits(host: LibraryHost): ResultsEdits {
  const latest = useRef(host)
  latest.current = host
  const [edits] = useState(() =>
    createResultsEdits({
      results: (patch, send) => latest.current.changeResults(patch, send),
      api,
      notify: ({ message, tone, durationMs, action }) => latest.current.toast.show(message, tone, durationMs, action),
      rescan: libraryKey => latest.current.rescan(libraryKey),
      keepFocus: () => {
        const focused = document.activeElement
        window.requestAnimationFrame(() => {
          if (focused && !focused.isConnected) latest.current.focusFallback.current?.focus()
        })
      },
    }),
  )
  return edits
}

export function useResultsEditsOf<T>(edits: ResultsEdits, select: (snapshot: ResultsEditsSnapshot) => T): T {
  return useSyncExternalStore(edits.subscribe, () => select(edits.getSnapshot()))
}

export function useResultsEdits<T>(select: (snapshot: ResultsEditsSnapshot) => T) {
  const edits = useContext(ResultsEditsContext) ?? noEdits()
  return [useResultsEditsOf(edits, select), edits.send] as const
}

function noEdits(): never {
  throw new Error('A card needs the library’s results edits')
}

export function useCloseCorrectionOnUnmount(card: string) {
  const edits = useContext(ResultsEditsContext)
  useEffect(() => () => void edits?.send({ type: 'close-match', card }), [edits, card])
}
