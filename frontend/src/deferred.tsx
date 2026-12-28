import { lazy, memo, useEffect, useState, type ComponentType } from 'react'
import { useToast } from './components/Toast'

export class ChunkLoadError extends Error {
  constructor(
    message: string,
    readonly allowRetry: () => void,
  ) {
    super(message)
  }
}

const RELOAD = { label: 'Reload', onClick: () => window.location.reload() }

type Loader<Props> = () => Promise<{ default: ComponentType<Props> }>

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
        throw new ChunkLoadError(
          `${label} could not be loaded. Reload to get the current version of SeaDex Companion.`,
          () => {
            Deferred = lazy(fetchCode)
          },
        )
      },
    ))
  // A lazy component keeps its failure for good. It is replaced only once an error boundary shows that failure: a part
  // still suspended starts over with each render, so replacing it earlier would fetch again without end.
  let Deferred = lazy(fetchCode)
  const Part = memo(function Part(props: Props) {
    // Chosen once per mount: changing the component later would discard what it holds, such as a draft.
    const [Component] = useState<ComponentType<Props>>(() => Loaded ?? Deferred)
    return <Component {...props} />
  })
  return Object.assign(Part, {
    preload: () => void fetchCode().catch(() => {}),
    ready: (): Promise<unknown> => fetchCode(),
    isReady: () => Loaded !== undefined,
  })
}

export const preloadOnIntent = (preload: () => void) => ({ onPointerEnter: preload, onFocus: preload })

export function whenIdle(task: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(task, { timeout: 5_000 })
    return () => window.cancelIdleCallback(id)
  }
  const id = window.setTimeout(task, 200)
  return () => window.clearTimeout(id)
}

interface OpenProps {
  open: boolean
  onClose: () => void
}

export function deferredWhenOpen<Props extends OpenProps>(load: Loader<Props>, label: string) {
  const Part = deferred(load, label)
  function WhenOpen(props: Props) {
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
  return Object.assign(WhenOpen, { preload: Part.preload })
}

export function showChunkFailure(toast: ReturnType<typeof useToast>, error: unknown): boolean {
  if (!(error instanceof ChunkLoadError)) return false
  toast.show(error.message, 'error', undefined, RELOAD)
  return true
}
