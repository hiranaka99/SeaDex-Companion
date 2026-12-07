import { lazy, memo, useEffect, useState, type ComponentType } from 'react'
import { useToast } from './components/Toast'

/** Code that could not be fetched, for example in a tab left open across an update that replaced it. */
export class ChunkLoadError extends Error {}

const RELOAD = { label: 'Reload', onClick: () => window.location.reload() }

type Loader<Props> = () => Promise<{ default: ComponentType<Props> }>

/**
 * Code fetched separately from the library, which is what almost every visit opens, so it is neither parsed nor run
 * before the library shows. `preload` fetches it ahead of its first use, and `ready` resolves once it has arrived.
 * Once the code has arrived it renders like any other component, with no placeholder; one rendered before that
 * suspends, and one that cannot be fetched throws a `ChunkLoadError` naming it by `label` and saying how to recover.
 */
export function deferred<Props extends object>(load: Loader<Props>, label = 'This page') {
  let Loaded: ComponentType<Props> | undefined
  let request: Promise<{ default: ComponentType<Props> }> | undefined
  const fetchCode = () =>
    (request ??= load().then(
      module => {
        Loaded = module.default
        return module
      },
      () => {
        request = undefined
        throw new ChunkLoadError(`${label} could not be loaded. Reload to get the current version of SeaDex Companion.`)
      },
    ))
  const Deferred = lazy(fetchCode)
  // Memoized, so a part given the props it had skips the render as a memoized part's own code would.
  const Part = memo(function Part(props: Props) {
    // Chosen once per mount: changing the component later would discard what it holds, such as a draft.
    const [Component] = useState<ComponentType<Props>>(() => Loaded ?? Deferred)
    return <Component {...props} />
  })
  return Object.assign(Part, {
    preload: () => void fetchCode().catch(() => {}),
    /** Rejects with a `ChunkLoadError` when the code cannot be fetched. */
    ready: (): Promise<unknown> => fetchCode(),
    isReady: () => Loaded !== undefined,
  })
}

/** Props that fetch `preload`'s code when the pointer rests on, or focus reaches, the control that would open it. */
export const preloadOnIntent = (preload: () => void) => ({ onPointerEnter: preload, onFocus: preload })

/** Runs `task` when the browser is next idle, or soon where it cannot say. Returns a cancel function. */
export function whenIdle(task: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(task, { timeout: 5_000 })
    return () => window.cancelIdleCallback(id)
  }
  const id = window.setTimeout(task, 200)
  return () => window.clearTimeout(id)
}

interface DialogProps {
  open: boolean
  onClose: () => void
}

/**
 * A dialog whose code is fetched on first opening, or earlier through `preload`. It renders nothing until its code is
 * in, so mounting it closed fetches nothing and opening it shows it complete rather than through a placeholder. A
 * dialog whose code cannot be fetched closes and says how to recover.
 */
export function deferredDialog<Props extends DialogProps>(load: Loader<Props>, label: string) {
  const Part = deferred(load, label)
  function Dialog(props: Props) {
    const [ready, setReady] = useState(Part.isReady)
    const toast = useToast()
    const { open, onClose } = props
    useEffect(() => {
      if (!open || ready) return
      let current = true
      Part.ready().then(
        () => {
          if (current) setReady(true)
        },
        (error: unknown) => {
          if (!current) return
          onClose()
          showChunkFailure(toast, error)
        },
      )
      return () => {
        current = false
      }
    }, [open, ready, onClose, toast])
    return ready ? <Part {...props} /> : null
  }
  return Object.assign(Dialog, { preload: Part.preload })
}

/** Reports `error` in a notice with a reload action when it is code that could not be fetched. */
export function showChunkFailure(toast: ReturnType<typeof useToast>, error: unknown): boolean {
  if (!(error instanceof ChunkLoadError)) return false
  toast.show(error.message, 'error', undefined, RELOAD)
  return true
}
