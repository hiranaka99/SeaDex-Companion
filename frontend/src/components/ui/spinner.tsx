import { memo } from 'react'
import { cx } from '../../styles'

const tones = {
  accent: 'border-accent/30 border-t-accent',
  bright: 'border-accent/30 border-t-accent-bright',
  muted: 'border-muted/30 border-t-accent',
  current: 'border-current/30 border-t-current',
  sky: 'border-sky/30 border-t-sky',
  good: 'border-good/35 border-t-good',
  bad: 'border-bad/35 border-t-bad',
}
const sizes = { xs: 'size-3', sm: 'size-3.5', default: 'size-4' }

export const Spinner = memo(function Spinner({
  tone = 'accent',
  size = 'default',
}: {
  tone?: keyof typeof tones
  size?: keyof typeof sizes
}) {
  return (
    <span
      data-slot="spinner"
      aria-hidden="true"
      className={cx('shrink-0 animate-spin rounded-full border-2', sizes[size], tones[tone])}
    />
  )
})
