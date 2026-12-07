import { memo } from 'react'
import { seasonParts } from '../../../shared/season-parts'
import { partStatus, seasonStatus, type PartKind } from '../../../shared/season-status'
import type { ResultItem } from '../types'
import { seasonLabel } from '../utils'
import { cx } from '../styles'
import Icon, { type IconName } from './Icons'

/** The colours and glyph of each reading; the words come from the season-status module. */
const TONES: Record<PartKind, { classes: string; color: string; icon: IconName }> = {
  upgrade: { classes: 'border-line-strong bg-accent/15', color: 'var(--color-accent-bright)', icon: 'arrow-up' },
  best: { classes: 'border-good/35 bg-good/12', color: 'var(--color-good)', icon: 'check' },
  alt: { classes: 'border-bad/35 bg-bad/12', color: 'var(--color-bad)', icon: 'info' },
  missing: { classes: 'border-dashed border-line-strong bg-canvas-soft', color: 'var(--color-muted)', icon: 'minus' },
  partial: { classes: 'border-warn/35 bg-warn/12', color: 'var(--color-warn)', icon: 'alert' },
  // The match itself is in doubt, so the chip says that instead of reporting SeaDex coverage.
  review: { classes: 'border-warn/45 bg-canvas-soft', color: 'var(--color-warn)', icon: 'search' },
}

/** A season's chip; with `onSelect`, a button that hands its season to that handler. */
function SeasonBadge({
  season,
  className,
  animeTitle = season.title,
  onSelect,
  onIntent,
}: {
  season: ResultItem
  className: string
  animeTitle?: string
  /** Shared by all of a card's badges, so a stable handler lets an unchanged badge skip the card's updates. */
  onSelect?: (season: ResultItem) => void
  /** With `onSelect`: the pointer rests on the badge or focus reaches it, so Details may open next. Stable too. */
  onIntent?: () => void
}) {
  // One segment per part SeaDex lists releases for, in layout order; the season's own reading without any.
  const segments = seasonParts(season)
    .filter(part => part.releases.length > 0)
    .map(part => ({ part, reading: partStatus(season, part) }))
  const readings = segments.length ? segments.map(segment => segment.reading) : [seasonStatus(season)]
  const tones = readings.map(reading => TONES[reading.kind])
  const tone = tones[0]
  const mixed = readings.some(reading => reading.kind !== readings[0].kind)
  // Each named part says its name; the unnamed part's segment has no label.
  const title =
    segments.length > 1
      ? segments.map(({ part, reading }) => `${part.key ? part.name : ''}: ${reading.label}`).join('; ')
      : readings[0].label

  const badgeClass = cx(
    className,
    'season-badge relative inline-flex min-h-8 min-w-11 items-center justify-center text-ink',
  )

  // Hard stops give each cour an equal segment, in cour order from left to right.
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
      {seasonLabel(season)}
      <span className="sr-only">: {title}</span>
      {onSelect && <span className="sr-only">; opens Details</span>}
    </Tag>
  )
}

export default memo(SeasonBadge)
