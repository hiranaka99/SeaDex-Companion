import type { ComponentProps } from 'react'
import { control, cx } from '../../styles'

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input data-slot="input" className={cx(control, 'text-ellipsis', className)} {...props} />
}
