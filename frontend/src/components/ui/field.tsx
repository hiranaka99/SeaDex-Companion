import { useId, type ComponentProps, type ReactNode } from 'react'
import { cx } from '../../styles'
import { Input } from './input'

interface Props extends ComponentProps<typeof Input> {
  label: string
  hint?: ReactNode
}

export function Field({ label, hint, children, className, ...input }: Props) {
  const generated = useId()
  const id = input.id ?? generated
  const hintId = hint ? id + '-hint' : undefined
  return (
    <div data-slot="field" className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-semibold text-ink">
        {label}
      </label>
      <Input id={id} aria-describedby={hintId} className={cx('w-full bg-canvas-soft', className)} {...input} />
      {hint && (
        <div id={hintId} className="text-xs text-muted-dim">
          {hint}
        </div>
      )}
      {children}
    </div>
  )
}
