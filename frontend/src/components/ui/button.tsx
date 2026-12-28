import type { ComponentProps } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { buttonBase } from '../../styles'

const buttonVariants = cva('', {
  variants: {
    variant: {
      primary: [
        buttonBase,
        'border-transparent bg-linear-to-b from-accent-bright to-accent text-on-accent enabled:shadow-[0_4px_12px_rgba(79,140,255,0.22)] enabled:hover:brightness-110',
      ],
      secondary: [
        buttonBase,
        'border-line-strong bg-panel text-ink enabled:hover:border-muted-dim/60 enabled:hover:bg-panel-raised',
      ],
      outline: [buttonBase, 'border-accent/35 bg-accent/10 text-accent-bright enabled:hover:bg-accent/18'],
      destructive: [buttonBase, 'border-bad/35 bg-bad/10 text-bad enabled:hover:bg-bad/18'],
      warning: [buttonBase, 'border-warn/35 bg-warn/10 text-warn enabled:hover:bg-warn/18'],
      icon: 'touch-target grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border border-line bg-panel-raised text-ink transition-colors disabled:cursor-not-allowed disabled:opacity-50',
    },
  },
  defaultVariants: { variant: 'secondary' },
})

export function Button({
  variant,
  className,
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants>) {
  return <button data-slot="button" type="button" className={buttonVariants({ variant, className })} {...props} />
}
