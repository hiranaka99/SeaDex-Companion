import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group'
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { preloadOnIntent } from '../deferred'
import { UpgradePlan } from '../deferred-parts'
import { readPreference, savePreference } from '../preferences'
import { STATUS_PRESENTATION } from '../status-presentation'
import { control, cx } from '../styles'
import type { GroupedCard } from '../types'
import Icon from './Icons'

const VIEW_KEY = 'seadex-library-view'
const PLAN_OPEN_KEY = 'seadex-upgrade-plan-open'
type Mode = 'browse' | 'compare'

export const planWasOpen = () => readPreference(PLAN_OPEN_KEY) === 'true'
export const rememberPlanOpen = (open: boolean) => savePreference(PLAN_OPEN_KEY, String(open))

export function useLibraryView() {
  const [mode, setMode] = useState<Mode>(() => (readPreference(VIEW_KEY) === 'compare' ? 'compare' : 'browse'))
  const choose = (next: Mode) => {
    setMode(next)
    savePreference(VIEW_KEY, next)
  }
  return { mode, choose }
}

const views = [
  { value: 'browse', label: 'Browse', icon: 'grid' },
  { value: 'compare', label: 'Compare', icon: 'split' },
  { value: 'plan', label: 'Upgrade plan', icon: 'plan' },
] as const

interface ToggleProps {
  mode: Mode | 'plan'
  choose: (next: Mode | 'plan') => void
  savedCount: number
  planDisabled: boolean
}

export function LibraryViewToggle({ mode, choose, savedCount, planDisabled }: ToggleProps) {
  return (
    <ToggleGroup
      type="single"
      value={mode}
      onValueChange={choose}
      aria-label="Library view"
      className="library-view-toggle flex max-w-full flex-wrap max-[600px]:order-last max-[600px]:w-full rounded-control border border-line bg-canvas-soft p-0.5 max-[600px]:p-0 max-[380px]:[&_svg]:hidden"
    >
      {views.map(({ value, label, icon }) => (
        <ToggleGroupItem
          key={value}
          value={value}
          aria-label={label}
          disabled={value === 'plan' && planDisabled}
          {...(value === 'plan' && preloadOnIntent(UpgradePlan.preload))}
          className={cx(
            'inline-flex min-h-9 items-center justify-center focus-visible:-outline-offset-2 transition-colors gap-1.5 rounded-lg px-3 text-sm font-bold disabled:cursor-not-allowed disabled:opacity-50 max-[600px]:grow max-[600px]:px-1.5 max-[600px]:text-xs',
            mode === value ? 'bg-accent/20 text-ink' : 'text-muted hover:bg-panel-raised hover:text-ink',
          )}
        >
          <Icon name={icon} size={15} className={mode === value ? 'text-accent-bright' : undefined} />
          {label}
          {value === 'plan' && savedCount > 0 && <span className="tabular-nums text-accent-bright">{savedCount}</span>}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

interface PickerProps {
  groups: GroupedCard[]
  selected: GroupedCard
  onSelect: (key: string) => void
}

export function ComparisonTitles({ groups, selected, onSelect }: PickerProps) {
  const current = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const button = current.current
    const list = button?.parentElement
    if (!button || !list) return
    const top = button.offsetTop
    if (top < list.scrollTop) list.scrollTop = top
    else if (top + button.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = top + button.offsetHeight - list.clientHeight
  }, [groups, selected])

  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const target =
      event.key === 'ArrowDown'
        ? index + 1
        : event.key === 'ArrowUp'
          ? index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? groups.length - 1
              : -1
    if (!groups[target]) return
    event.preventDefault()
    onSelect(groups[target].key)
    event.currentTarget.parentElement?.querySelectorAll('button')[target]?.focus({ preventScroll: true })
  }

  return (
    <>
      <select
        aria-label="Title to compare"
        className={cx(control, 'comparison-select w-full min-w-0 cursor-pointer text-ellipsis')}
        value={selected.key}
        onChange={event => onSelect(event.target.value)}
      >
        {groups.map(group => (
          <option key={group.key} value={group.key}>
            {group.title} · {group.source} · {group.titleStatus.label}
          </option>
        ))}
      </select>
      <div
        className="comparison-titles app-scrollbar relative min-w-0 flex-col gap-1 overflow-y-auto p-1"
        role="group"
        aria-label="Titles to compare"
      >
        {groups.map((group, index) => {
          const chosen = group === selected
          const status = STATUS_PRESENTATION[group.titleStatus.kind]
          return (
            <button
              type="button"
              key={group.key}
              ref={chosen ? current : undefined}
              aria-pressed={chosen}
              tabIndex={chosen ? 0 : -1}
              className={cx(
                'flex shrink-0 cursor-pointer items-center gap-3 rounded-control border p-2 text-left',
                chosen ? 'border-accent bg-accent/15' : 'border-transparent hover:bg-panel',
              )}
              onClick={() => onSelect(group.key)}
              onKeyDown={event => navigate(event, index)}
            >
              <span className="relative grid h-15 w-10 shrink-0 place-items-center overflow-hidden rounded-md bg-panel-raised text-muted">
                <Icon name="library" size={18} />
                {group.image && (
                  <img
                    className="absolute inset-0 size-full object-cover"
                    src={group.image}
                    alt=""
                    width={40}
                    height={60}
                    loading="lazy"
                    decoding="async"
                    onError={event => {
                      event.currentTarget.hidden = true
                    }}
                  />
                )}
              </span>
              <span className="min-w-0 wrap-anywhere">
                <span className="block text-sm leading-snug font-bold text-ink">{group.title}</span>
                <span className="block text-xs text-muted">{group.source}</span>
                <span className={cx('mt-1 flex items-center gap-1 text-xs font-semibold', status.tone)}>
                  <Icon name={status.icon} size={14} className="shrink-0" />
                  {group.titleStatus.label}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </>
  )
}
