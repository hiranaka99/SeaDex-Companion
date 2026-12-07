import { Component, lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react'
import { useToast } from './components/Toast'

/** Code that could not be fetched, for example in a tab left open across an update that replaced it. */
export class ChunkLoadError extends Error {}

const RELOAD = { label: 'Reload', onClick: () => window.location.reload() }

type Loader<Props> = () => Promise<{ default: ComponentType<Props> }>

/**
 * Code fetched separately from the library, which is what almost every visit opens, so it is neither parsed nor run
 * before the library shows. `preload` fetches it ahead of its first use. Once the code has arrived it renders like any
 * other component, with no placeholder; one rendered before that suspends, and one that cannot be fetched throws a
 * `ChunkLoadError` saying how to recover.
 */
export function deferred<Props extends object>(load: Loader<Props>, what = 'This page') {
  let Loaded: ComponentType<Props> | undefined
  let request: Promise<{ default: ComponentType<Props> }> | undefined
  const preload = () =>
    (request ??= load().then(
      module => {
        Loaded = module.default
        return module
      },
      () => {
        request = undefined
        throw new ChunkLoadError(`${what} could not be loaded. Reload to get the current version of SeaDex Companion.`)
      },
    ))
  const Deferred = lazy(preload)
  function Part(props: Props) {
    // Chosen once per mount: changing the component later would discard what it holds, such as a draft.
    const [Component] = useState<ComponentType<Props>>(() => Loaded ?? Deferred)
    return <Component {...props} />
  }
  return Object.assign(Part, { preload: () => void preload().catch(() => {}) })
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
 * A dialog whose code is fetched on first opening, or earlier through `preload`. Until then it renders nothing, so
 * mounting it closed fetches nothing. A dialog whose code cannot be fetched closes and says how to recover; any other
 * error reaches the boundary around it as before.
 */
export function deferredDialog<Props extends DialogProps>(load: Loader<Props>, what: string) {
  const Part = deferred(load, what)
  function Dialog(props: Props) {
    const [opened, setOpened] = useState(props.open)
    const toast = useToast()
    if (props.open && !opened) setOpened(true)
    if (!opened) return null
    return (
      <ChunkFailure
        onFailure={error => {
          setOpened(false)
          props.onClose()
          toast.show(error.message, 'error', undefined, RELOAD)
        }}
      >
        <Suspense fallback={null}>
          <Part {...props} />
        </Suspense>
      </ChunkFailure>
    )
  }
  return Object.assign(Dialog, { preload: Part.preload })
}

/** A toast that reports `error` when it is a chunk that could not be fetched, with a reload action. */
export function showChunkFailure(toast: ReturnType<typeof useToast>, error: unknown): boolean {
  if (!(error instanceof ChunkLoadError)) return false
  toast.show(error.message, 'error', undefined, RELOAD)
  return true
}

/** Catches only a chunk that could not be fetched; every other error passes on to the boundary above. */
class ChunkFailure extends Component<
  { children: ReactNode; onFailure: (error: ChunkLoadError) => void },
  { error: unknown }
> {
  state: { error: unknown } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error }
  }

  componentDidCatch(error: unknown): void {
    if (error instanceof ChunkLoadError) this.props.onFailure(error)
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    // Rethrown from here, the error reaches the boundary above, which reports it as it reports the dialog's own.
    if (!(error instanceof ChunkLoadError)) throw error
    return null
  }
}
