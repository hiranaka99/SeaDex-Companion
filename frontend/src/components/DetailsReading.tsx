import type { PreciseKind, Reading } from '../../../shared/season-status'
import { cx } from '../styles'
import { STATUS_PRESENTATION } from '../status-presentation'
import Icon from './Icons'

export default function DetailsReading({ reading }: { reading: Reading<PreciseKind> }) {
  const { icon, tone } = STATUS_PRESENTATION[reading.kind]
  return (
    <span className={cx('details-quality', tone)} data-quality={reading.kind}>
      <Icon name={icon} size={15} />
      <span>{reading.label}</span>
    </span>
  )
}
