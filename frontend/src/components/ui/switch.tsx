import type { ComponentProps } from 'react'
import * as SwitchPrimitive from '@radix-ui/react-switch'

export function Switch(props: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className="relative h-7 w-12 shrink-0 cursor-pointer rounded-full bg-line-strong transition-colors data-[state=checked]:bg-accent"
      {...props}
    >
      <SwitchPrimitive.Thumb className="absolute top-1 left-1 size-5 rounded-full bg-white shadow transition-transform data-[state=checked]:translate-x-5" />
    </SwitchPrimitive.Root>
  )
}
