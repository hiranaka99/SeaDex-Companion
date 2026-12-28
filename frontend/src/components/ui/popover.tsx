import type { ComponentProps } from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { cx } from '../../styles'

export const Popover = PopoverPrimitive.Root
export const PopoverAnchor = PopoverPrimitive.Anchor
export const PopoverTrigger = PopoverPrimitive.Trigger

export function PopoverContent({ className, ...props }: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className={cx(
          'app-scrollbar z-60 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto rounded-control border border-line-strong bg-panel-raised shadow-card',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}
