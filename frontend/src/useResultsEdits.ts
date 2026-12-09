import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import * as api from './api'
import { createResultsEdits, type ChangeResults, type ResultsEdits, type ResultsEditsSnapshot } from './results-edits'
import type { useToast } from './components/Toast'

interface LibraryHost {
  /** The library data hook's `changeResults`. */
  changeResults: ChangeResults
  toast: ReturnType<typeof useToast>
  /** Rescans the title a library key names. */
  rescan: (libraryKey: string) => void
  /** Where focus goes when a review takes away the button that sent it. */
  focusFallback: RefObject<HTMLElement | null>
}

/** The library's results edits, for the cards and their details below the library page. */
export const ResultsEditsContext = createContext<ResultsEdits | null>(null)

/**
 * Creates the library's results edits (`results-edits.ts`) over the browser's adapter of their ports: the library data
 * hook's shown results, the api, the toasts, the title rescan and the page's focus. The library page makes one and
 * gives it to its cards through `ResultsEditsContext`.
 */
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

/** What `select` picks from the edits' snapshot, rendered again only when it changes. */
export function useResultsEditsOf<T>(edits: ResultsEdits, select: (snapshot: ResultsEditsSnapshot) => T): T {
  return useSyncExternalStore(edits.subscribe, () => select(edits.getSnapshot()))
}

/**
 * The library's results edits as a card or its details reach them: what `select` picks from their snapshot (it must
 * return a value the snapshot holds, or a primitive) and `send`, which is stable.
 */
export function useResultsEdits<T>(select: (snapshot: ResultsEditsSnapshot) => T) {
  const edits = useContext(ResultsEditsContext) ?? noEdits()
  return [useResultsEditsOf(edits, select), edits.send] as const
}

function noEdits(): never {
  throw new Error('A card needs the library’s results edits')
}

/** Closes the match correction of this card when the card goes away, as its dialog goes with it. */
export function useCloseCorrectionOnUnmount(card: string) {
  const edits = useContext(ResultsEditsContext)
  useEffect(() => () => void edits?.send({ type: 'close-match', card }), [edits, card])
}
