import { cx } from '../styles'

/** The share of the track a bar that has begun but measured nothing yet still fills, so it does not read as empty. */
const SLIVER_PERCENT = 2

/**
 * The filled share of a progress track. It keeps the track's full width and grows with `scaleX`, so a progress
 * update animates on the compositor instead of re-laying out the bar. The track clips its rounded ends.
 * With `sliver` (the default) the bar fills at least a sliver of the track; without it, 0% shows nothing.
 */
export default function ProgressFill({
  percent,
  className,
  sliver = true,
}: {
  percent: number
  className: string
  sliver?: boolean
}) {
  const scale = Math.min(100, Math.max(sliver ? SLIVER_PERCENT : 0, percent)) / 100
  return (
    <div
      className={cx('progress-fill h-full origin-left rounded-full transition-transform duration-500', className)}
      style={{ transform: `scaleX(${scale})` }}
    />
  )
}
