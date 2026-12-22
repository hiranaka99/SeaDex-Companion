import { memo } from 'react'
import type { PartKind } from '../../../shared/season-status'
import type { SeasonSummary } from '../season-summary'
import type { ResultItem } from '../types'
import { formatBytes } from '../utils'
import { cx } from '../styles'
import Icon, { type IconName } from './Icons'

const TONES: Record<PartKind, { classes: string; color: string; icon: IconName }> = {
  upgrade: { classes: 'border-line-strong bg-accent/15', color: 'var(--color-accent-bright)', icon: 'arrow-up' },
  best: { classes: 'border-good/35 bg-good/12', color: 'var(--color-good)', icon: 'check' },
  alt: { classes: 'border-bad/35 bg-bad/12', color: 'var(--color-bad)', icon: 'info' },
  missing: { classes: 'border-dashed border-line-strong bg-canvas-soft', color: 'var(--color-muted)', icon: 'minus' },
  partial: { classes: 'border-warn/35 bg-warn/12', color: 'var(--color-warn)', icon: 'alert' },
  review: { classes: 'border-warn/45 bg-canvas-soft', color: 'var(--color-warn)', icon: 'search' },
  ignored: { classes: 'border-line-strong bg-canvas-soft', color: 'var(--color-muted)', icon: 'eye-off' },
}

function SeasonBadge({
  season,
  summary,
  className,
  animeTitle = season.title,
  onSelect,
  onIntent,
  selected,
}: {
  season: ResultItem
  summary: SeasonSummary
  className: string
  animeTitle?: string
  onSelect?: (season: ResultItem) => void
  onIntent?: () => void
  selected?: boolean
}) {
  const { segments, title, label } = summary.badge
  const tones = segments.map(reading => TONES[reading.kind])
  const tone = tones[0]
  const mixed = segments.some(reading => reading.kind !== segments[0].kind)

  const badgeClass = cx(
    className,
    'season-badge relative inline-flex min-h-8 min-w-11 items-center justify-center text-ink',
  )

  const gradient = (opacity: number) =>
    `linear-gradient(to right, ${tones
      .map((partTone, index) => {
        const color = `color-mix(in srgb, ${partTone.color} ${opacity}%, transparent)`
        return `${color} ${(index * 100) / tones.length}%, ${color} ${((index + 1) * 100) / tones.length}%`
      })
      .join(', ')})`

  const Tag = onSelect ? 'button' : 'span'
  return (
    <Tag
      {...(onSelect
        ? { type: 'button' as const, onClick: () => onSelect(season), onPointerEnter: onIntent, onFocus: onIntent }
        : {})}
      className={cx(
        badgeClass,
        onSelect && 'touch-target cursor-pointer transition-colors hover:border-accent-bright',
        mixed ? 'border-transparent' : tone.classes,
      )}
      title={title}
      aria-pressed={selected}
      style={
        mixed
          ? {
              background: `${gradient(12)} padding-box, linear-gradient(var(--color-canvas-soft), var(--color-canvas-soft)) padding-box, ${gradient(35)} border-box`,
            }
          : undefined
      }
    >
      <span className="sr-only">{animeTitle} · </span>
      <span className="season-badge-glyphs mr-1 inline-flex items-center gap-0.5" aria-hidden="true">
        {tones.map((partTone, index) => (
          <span key={index} className="inline-flex" style={{ color: partTone.color }}>
            <Icon name={partTone.icon} size={12} />
          </span>
        ))}
      </span>
      {label}
      {selected !== undefined && (
        <span className="comparison-held min-w-0 text-left text-sm font-semibold wrap-anywhere">
          {season.have.join(', ') || 'Group unknown'}
          <span className="block text-xs font-normal text-muted">
            {formatBytes(season.local_size) || 'Size unknown'}
          </span>
        </span>
      )}
      <span className="sr-only">: {title}</span>
      {selected !== undefined && (
        <span className="comparison-status" aria-hidden="true">
          {summary.reading.label}
        </span>
      )}
      {onSelect && selected === undefined && <span className="sr-only">; opens Details</span>}
    </Tag>
  )
}

export default memo(SeasonBadge)
