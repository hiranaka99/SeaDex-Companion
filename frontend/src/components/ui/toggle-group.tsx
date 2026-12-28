import type { ComponentProps } from 'react'
import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group'
import { cx } from '../../styles'

type Props<T extends string> = {
  'aria-label': string
  className: string
  children: React.ReactNode
} & (
  | { type: 'single'; value: T; onValueChange: (value: T) => void }
  | { type: 'multiple'; value: string[]; onValueChange: (value: string[]) => void }
)

export function ToggleGroup<T extends string>(props: Props<T>) {
  if (props.type === 'multiple') return <ToggleGroupPrimitive.Root data-slot="toggle-group" {...props} />
  return (
    <ToggleGroupPrimitive.Root
      data-slot="toggle-group"
      orientation="horizontal"
      {...props}
      onValueChange={(value: string) => {
        if (value) props.onValueChange(value as T)
      }}
    />
  )
}

export function ToggleGroupItem({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cx('touch-target cursor-pointer', className)}
      {...props}
    />
  )
}
