import type { BulkScope } from '../bulk-session'
import { control, cx } from '../styles'

export default function BulkScopeSelector({
  value,
  onChange,
  filteredCount,
  savedCount,
  allCount,
  description,
  disabled = false,
  onClearFilters,
}: {
  value: BulkScope
  onChange: (value: BulkScope) => void
  filteredCount: number
  savedCount: number
  allCount: number
  description: string
  disabled?: boolean
  onClearFilters?: () => void
}) {
  return (
    <div className="space-y-1.5">
      <label className="flex flex-wrap items-center gap-2 text-sm font-semibold">
        Show
        <select
          aria-label="Upgrade plan scope"
          className={cx(control, 'min-w-0 max-w-full flex-1 max-[600px]:basis-full')}
          value={value}
          disabled={disabled}
          onChange={event => onChange(event.target.value as BulkScope)}
        >
          {(savedCount > 0 || value === 'saved') && <option value="saved">My picks ({savedCount})</option>}
          <option value="filtered">
            Current results ({filteredCount} {filteredCount === 1 ? 'title' : 'titles'})
          </option>
          <option value="all">
            Entire library ({allCount} {allCount === 1 ? 'title' : 'titles'})
          </option>
        </select>
      </label>
      <p className="m-0 text-xs text-muted">
        {value === 'saved'
          ? 'Your picks are saved automatically in this browser.'
          : value === 'filtered'
            ? `${description}. Includes every matching page.`
            : 'All library titles, regardless of your search, source, or status filters.'}
        {value === 'filtered' && onClearFilters && !disabled && (
          <button
            type="button"
            className="touch-target ml-2 cursor-pointer font-semibold text-accent-bright hover:underline"
            onClick={onClearFilters}
          >
            Clear filters
          </button>
        )}
      </p>
    </div>
  )
}
