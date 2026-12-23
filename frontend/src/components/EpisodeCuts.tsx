import { useId } from 'react'
import type { CutsView } from '../episode-cuts'
import { cx } from '../styles'

interface Props {
  view: CutsView
  name: string
  disabled: boolean
  onChoose: (file: string) => void
}

export default function EpisodeCuts({ view, name, disabled, onChoose }: Props) {
  const id = useId()
  if (view.usenet)
    return (
      <p className="episode-cuts m-0 text-xs text-muted" role="note">
        {view.choices.map(({ episodes, cuts }) => `${episodes}: ${cuts.map(cut => cut.label).join(', ')}`).join(' · ')}.
        An NZB downloads every cut, and Sonarr decides which one to keep. Use a torrent to choose.
      </p>
    )
  return view.choices.map(({ episodes, cuts }) => (
    <div
      key={episodes}
      className="episode-cuts flex flex-wrap items-center gap-1.5 text-xs"
      role="radiogroup"
      aria-label={`Cut of ${episodes} · ${name}`}
    >
      <span className="mr-1 font-semibold text-muted">{episodes}</span>
      {cuts.map(cut => (
        <label
          key={cut.file}
          title={cut.file}
          className={cx(
            'inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 font-semibold transition-colors',
            'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent-bright',
            cut.checked ? 'border-accent bg-accent/14 text-ink' : 'border-line bg-panel text-muted',
            disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:text-ink',
          )}
        >
          <input
            type="radio"
            className="accent-accent"
            name={`${id}-${episodes}`}
            checked={cut.checked}
            disabled={disabled}
            onChange={() => onChoose(cut.file)}
          />
          <span>{cut.label}</span>
          <span className="font-normal tabular-nums text-muted">{cut.size}</span>
        </label>
      ))}
    </div>
  ))
}
