import { cx } from '../styles'

const SLIVER_PERCENT = 2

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
