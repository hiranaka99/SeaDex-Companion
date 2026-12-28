import { useRef, useState, type ReactElement } from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'

export const TooltipProvider = TooltipPrimitive.Provider

export function Tooltip({
  label,
  children,
  side = 'top',
}: {
  label?: string
  children: ReactElement
  side?: 'top' | 'right'
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  return (
    <TooltipPrimitive.Root
      open={Boolean(label && host)}
      onOpenChange={open => setHost(open && label ? (trigger.current?.closest('dialog') ?? document.body) : null)}
    >
      <TooltipPrimitive.Trigger ref={trigger} asChild>
        {children}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal container={host}>
        <TooltipPrimitive.Content
          data-slot="tooltip-content"
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="z-50 max-w-[min(20rem,calc(100vw-1rem))] rounded-lg border border-line-strong bg-panel-raised px-3 py-1.5 text-xs font-semibold text-ink shadow-card wrap-anywhere"
        >
          {label}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}
