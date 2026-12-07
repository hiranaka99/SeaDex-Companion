import { cx } from '../styles'

/**
 * The filled share of a progress track. It keeps the track's full width and grows with `scaleX`, so a progress
 * update animates on the compositor instead of re-laying out the bar. The track clips its rounded ends.
 */
export default function ProgressFill({ percent, className }: { percent: number; className: string }) {
  const scale = Math.min(100, Math.max(0, percent)) / 100
  return (
    <div
      className={cx('progress-fill h-full origin-left transition-transform duration-500', className)}
      style={{ transform: `scaleX(${scale})` }}
    />
  )
}
