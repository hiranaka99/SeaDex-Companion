import { useId } from 'react'
import type { DownloadProtocol } from '../api'
import type { MethodView } from '../send-routes'
import { cx } from '../styles'

interface Props {
  method: MethodView
  label: string
  onPick: (protocol: DownloadProtocol) => void
}

export default function MethodPicker({ method, label, onPick }: Props) {
  const name = useId()
  const option = (protocol: DownloadProtocol, text: string, chosen: string) => {
    const view = method[protocol]
    return (
      view && (
        <label
          title={view.title}
          className={cx(
            'touch-target inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors',
            'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent-bright',
            view.checked ? chosen : 'border-line bg-panel text-muted',
            view.disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:text-ink',
          )}
        >
          <input
            type="radio"
            className="accent-accent"
            name={name}
            checked={view.checked}
            disabled={view.disabled}
            aria-description={view.title}
            onChange={() => onPick(protocol)}
          />
          {text}
        </label>
      )
    )
  }
  return (
    <div className="release-method flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label={label}>
      {option('torrent', 'Torrent', 'border-accent bg-accent/14 text-ink')}
      {option('usenet', 'Usenet', 'border-sky bg-sky/14 text-ink')}
    </div>
  )
}
