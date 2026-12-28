import { Input } from '../ui/input'
import { Button } from '../ui/button'
import { Spinner } from '../ui/spinner'
import { Switch } from '../ui/switch'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { Field as TextField } from '../ui/field'
import type { DownloadMode } from '../../../../shared/download-contracts'
import type { ArrTagKey } from '../../../../shared/settings'
import { useEffect, useMemo, useState, useId, type ReactNode } from 'react'
import { copyText } from '../../clipboard'
import type { Config } from '../../types'
import Icon from '../Icons'
import BrandLogo, { type BrandName } from '../BrandLogo'
import { useToast } from '../Toast'
import { buttonBase, cx } from '../../styles'
import { limitValue } from '../../usenet-review'
import { offeredSuggestions, parseList, sameList } from '../../list-field'

export type StringField =
  | 'sonarr_url'
  | 'sonarr_key'
  | 'radarr_url'
  | 'radarr_key'
  | 'sonarr_category'
  | 'radarr_category'
  | 'qbittorrent_url'
  | 'qbittorrent_user'
  | 'qbittorrent_pass'
  | 'sabnzbd_url'
  | 'sabnzbd_key'
  | 'sabnzbd_sonarr_category'
  | 'sabnzbd_radarr_category'
  | 'animetosho_url'
  | 'amenzb_url'
  | 'amenzb_key'
  | 'prowlarr_url'
  | 'prowlarr_key'
  | 'webhook'
  | ArrTagKey
export type ConnectionState = { phase: 'idle' | 'testing' | 'success' | 'error'; message?: string }
export const downloadModes: [DownloadMode, string][] = [
  ['torrent_only', 'Torrents only (qBittorrent)'],
  ['usenet_only', 'Usenet only (SABnzbd)'],
  ['choose', 'Choose per release'],
]
export const subheading = 'm-0 text-base font-bold'

interface InputFieldProps {
  label: string
  value: string
  onChange: (value: string) => void
  type?: string
  name?: string
  hint?: string
  placeholder?: string
  required?: boolean
  configured?: boolean
  onClear?: () => void
  clearLabel?: string
}

export function InputField({
  label,
  value,
  onChange,
  type = 'text',
  name,
  hint,
  placeholder,
  required,
  configured,
  onClear,
  clearLabel,
}: InputFieldProps) {
  return (
    <TextField
      label={label}
      type={type}
      name={name}
      placeholder={configured ? '••••••••  Configured' : placeholder}
      required={required}
      value={value}
      onChange={event => onChange(event.target.value)}
      hint={
        configured ? (
          <div className="flex items-center justify-between gap-3 text-muted">
            <span className="inline-flex items-start gap-1">
              <Icon name="check" size={12} className="mt-0.5 shrink-0 text-good" />
              Stored securely; blank keeps the current value
            </span>
            {onClear && (
              <button
                className="touch-target shrink-0 cursor-pointer rounded-lg px-2 py-1 font-bold text-bad hover:bg-bad/10 hover:underline"
                type="button"
                aria-label={clearLabel || `Clear stored ${label}`}
                onClick={onClear}
              >
                Clear
              </button>
            )}
          </div>
        ) : (
          hint
        )
      }
    />
  )
}

interface FieldProps extends Omit<InputFieldProps, 'value' | 'onChange' | 'clearLabel'> {
  name: StringField
  form: Config
  set: (name: StringField, value: string) => void
}

export function Field({ name, form, set, ...field }: FieldProps) {
  return (
    <InputField
      {...field}
      name={name}
      value={form[name]}
      onChange={value => set(name, value)}
      clearLabel={`Clear stored ${name.replace(/_/g, ' ')}`}
    />
  )
}

export function LimitField({
  label,
  value,
  max,
  onChange,
  name,
  hint,
}: {
  label: string
  value: number
  max: number
  onChange: (value: number) => void
  name?: string
  hint?: string
}) {
  return (
    <TextField
      label={label}
      hint={hint}
      className="no-spinner tabular-nums"
      type="number"
      inputMode="numeric"
      name={name}
      min="0"
      max={max}
      step="1"
      placeholder="0"
      value={value}
      onChange={event => onChange(limitValue(event.target.value, max))}
    />
  )
}

const NO_SUGGESTIONS: string[] = []

interface ListFieldProps {
  label: string
  values: string[]
  onChange: (values: string[]) => void
  hint?: string
  placeholder?: string
  suggestions?: string[]
  suggestionsLabel?: string
}

export function ListField({
  label,
  values,
  onChange,
  hint,
  placeholder,
  suggestions = NO_SUGGESTIONS,
  suggestionsLabel,
}: ListFieldProps) {
  // The text is kept as typed; reformatting on every keystroke would swallow the comma just entered.
  const [text, setText] = useState(values.join(', '))
  useEffect(() => {
    setText(current =>
      sameList(parseList(current, [...values, ...suggestions]), values) ? current : values.join(', '),
    )
  }, [values, suggestions])
  const selected = new Map(values.map(value => [value.toLowerCase(), value]))
  const offered = useMemo(() => offeredSuggestions(suggestions), [suggestions])
  return (
    <TextField
      label={label}
      hint={hint}
      type="text"
      placeholder={placeholder}
      value={text}
      onChange={event => {
        setText(event.target.value)
        onChange(parseList(event.target.value, [...values, ...suggestions]))
      }}
    >
      {offered.length > 0 && (
        <ToggleGroup
          type="multiple"
          value={values}
          onValueChange={onChange}
          className="mt-1 flex flex-wrap gap-1.5"
          aria-label={suggestionsLabel || `${label}: known values`}
        >
          {offered.map(name => (
            <ToggleGroupItem
              key={name}
              value={selected.get(name.toLowerCase()) ?? name}
              className="max-w-full rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors wrap-anywhere data-[state=on]:border-accent data-[state=on]:bg-accent/14 data-[state=on]:text-ink data-[state=off]:border-line data-[state=off]:bg-canvas-soft data-[state=off]:text-muted data-[state=off]:hover:border-line-strong data-[state=off]:hover:text-ink"
            >
              {name}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
    </TextField>
  )
}

export function ToggleRow({
  id,
  label,
  hint,
  checked,
  onChange,
  className,
}: {
  id?: string
  label: string
  hint?: string
  checked: boolean
  onChange: (checked: boolean) => void
  className?: string
}) {
  const generatedId = useId()
  const labelId = id ? `${id}-label` : generatedId
  const hintId = labelId + '-hint'
  return (
    <label className={cx('flex min-h-11 cursor-pointer items-center justify-between gap-4', className)}>
      <span className="min-w-0">
        <span id={labelId} className="block text-sm font-bold">
          {label}
        </span>
        {hint && (
          <span id={hintId} className="mt-1 block text-xs text-muted">
            {hint}
          </span>
        )}
      </span>
      <Switch
        aria-labelledby={labelId}
        aria-describedby={hint ? hintId : undefined}
        checked={checked}
        onCheckedChange={onChange}
      />
    </label>
  )
}

export function IntegrationCard({
  brand,
  title,
  description,
  configured,
  disabled,
  connection,
  onTest,
  testLabel = 'Test connection',
  footerAction,
  children,
}: {
  brand: BrandName
  title: string
  description: string
  configured: boolean
  disabled?: boolean
  connection: ConnectionState
  onTest: () => void
  testLabel?: string
  footerAction?: ReactNode
  children: ReactNode
}) {
  const badge =
    connection.phase === 'success'
      ? ['bg-good/10 text-ink border-good/25', 'Connected']
      : connection.phase === 'error'
        ? ['bg-bad/10 text-ink border-bad/25', 'Connection failed']
        : disabled
          ? ['bg-panel-raised text-muted border-line', 'Disabled']
          : configured
            ? ['bg-accent/10 text-ink border-accent/25', 'Configured']
            : ['bg-panel-raised text-ink border-line', 'Not configured']
  return (
    <section className="flex flex-col rounded-card border border-line bg-panel p-5 max-[600px]:p-4">
      <header className="mb-5 grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 max-[600px]:grid-cols-[auto_minmax(0,1fr)] max-[600px]:gap-2">
        <span className="grid size-10 shrink-0 place-items-center text-accent-bright">
          <BrandLogo name={brand} size={22} tile />
        </span>
        <div className="min-w-0">
          <h3 className={cx(subheading, 'wrap-anywhere')}>{title}</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted">{description}</p>
        </div>
        <span
          className={cx(
            'max-w-full rounded-full border max-[600px]:col-start-2 max-[600px]:w-fit px-2.5 py-1 text-xs font-semibold',
            badge[0],
          )}
        >
          {badge[1]}
        </span>
      </header>
      <div className="flex flex-1 flex-col gap-4">{children}</div>
      <div className="mt-5 border-t border-line pt-4">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={cx(
              buttonBase,
              'min-w-min! flex-1 max-[600px]:px-2 border-line-strong bg-canvas-soft text-ink enabled:hover:border-accent enabled:hover:bg-panel-raised',
            )}
            onClick={onTest}
            disabled={connection.phase === 'testing'}
          >
            {connection.phase === 'testing' ? <Spinner tone="muted" size="sm" /> : <Icon name="refresh" size={15} />}{' '}
            {connection.phase === 'testing' ? 'Testing connection…' : testLabel}
          </button>
          {footerAction}
        </div>
        {connection.phase === 'error' && <p className="mt-2 text-center text-xs text-bad">{connection.message}</p>}
        {connection.phase === 'success' && connection.message && (
          <p className="mt-2 text-center text-xs text-muted">{connection.message}</p>
        )}
      </div>
    </section>
  )
}

export function CopyRow({ label, value }: { label: string; value: string }) {
  const toast = useToast()
  const inputId = useId()
  const copy = async () => {
    try {
      await copyText(value)
      toast.show(`${label} webhook URL copied`, 'success')
    } catch {
      toast.show('Could not copy automatically; select the URL and copy it manually', 'error')
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label
        htmlFor={inputId}
        className="w-24 shrink-0 truncate text-xs font-semibold text-ink max-[600px]:w-full"
        title={label}
      >
        {label}
      </label>
      <Input
        id={inputId}
        readOnly
        value={value}
        onFocus={event => event.currentTarget.select()}
        className="min-w-0 flex-1 bg-canvas-soft font-mono text-xs"
      />
      <Button aria-label={`Copy ${label} webhook URL`} onClick={() => void copy()}>
        <Icon name="copy" size={15} /> Copy
      </Button>
    </div>
  )
}

export function ConfigSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-4 max-[1100px]:grid-cols-1">
      {Array.from({ length: 4 }, (_, index) => (
        <div key={index} className="rounded-2xl border border-line bg-panel p-5">
          <div className="mb-5 flex gap-3">
            <div className="skeleton size-10 rounded-xl" />
            <div className="flex-1 space-y-2">
              <div className="skeleton h-4 w-1/3 rounded" />
              <div className="skeleton h-3 w-2/3 rounded" />
            </div>
          </div>
          <div className="space-y-4">
            <div className="skeleton h-14 rounded-lg" />
            <div className="skeleton h-14 rounded-lg" />
            <div className="skeleton h-10 rounded-lg" />
          </div>
        </div>
      ))}
    </div>
  )
}
