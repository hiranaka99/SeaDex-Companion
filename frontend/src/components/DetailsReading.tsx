import type { PreciseKind, Reading } from '../../../shared/season-status'
import { cx } from '../styles'
import Icon, { type IconName } from './Icons'

export const PRECISE_ICONS: Record<PreciseKind, IconName> = {
  best: 'check',
  upgrade: 'arrow-up',
  review: 'alert',
  partial: 'info',
  missing: 'minus',
  incomplete: 'alert',
  ignored: 'eye-off',
}

/** The same tones as the library card: green owned, blue upgrade, amber attention, muted absence. */
export const PRECISE_TONES: Record<PreciseKind, string> = {
  best: 'text-good',
  upgrade: 'text-accent-bright',
  review: 'text-warn',
  partial: 'text-warn',
  missing: 'text-muted',
  incomplete: 'text-warn',
  ignored: 'text-muted',
}

/** A season's or a part's precise reading, as the release details show it. */
export default function DetailsReading({ reading }: { reading: Reading<PreciseKind> }) {
  return (
    <span className={cx('details-quality', PRECISE_TONES[reading.kind])} data-quality={reading.kind}>
      <Icon name={PRECISE_ICONS[reading.kind]} size={15} />
      <span>{reading.label}</span>
    </span>
  )
}
