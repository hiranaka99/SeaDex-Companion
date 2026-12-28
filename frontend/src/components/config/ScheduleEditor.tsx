import { Input } from '../ui/input'
import { Button } from '../ui/button'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { useMemo } from 'react'
import { type ScanSchedule } from '../../types'
import Icon from '../Icons'
import { formatLocaleDateTime, isValidTimeZone } from '../../../../shared/datetime-format'
import { buttonBase, control, cx } from '../../styles'

import { nextScanLine, WEEKDAYS } from '../../schedule-text'
import { ToggleRow, subheading } from './parts'

export function scheduleErrors(schedule: ScanSchedule): string[] {
  const errors: string[] = []
  if (!schedule.enabled) return errors
  if (schedule.mode === 'interval' && schedule.interval_minutes < 5) errors.push('Interval must be at least 5 minutes')
  if (schedule.mode !== 'interval' && schedule.times.length === 0) errors.push('Add at least one time')
  if (schedule.mode !== 'interval' && new Set(schedule.times).size !== schedule.times.length)
    errors.push('Scheduled times must be unique')
  if (schedule.mode === 'weekly' && schedule.weekdays.length === 0) errors.push('Select at least one weekday')
  if (schedule.mode !== 'interval' && !isValidTimeZone(schedule.timezone)) errors.push('Enter a valid IANA timezone')
  return errors
}

export function ScheduleEditor({
  schedule,
  savedSchedule,
  errors,
  nextCheck,
  onChange,
  onRunNow,
  disabled,
}: {
  schedule: ScanSchedule
  savedSchedule: ScanSchedule
  errors: readonly string[]
  nextCheck: number | null
  onChange: (changes: Partial<ScanSchedule>) => void
  onRunNow: () => void
  disabled: boolean
}) {
  const valid = errors.length === 0
  const nextScan = useMemo(
    () => (valid ? nextScanLine(schedule, savedSchedule, nextCheck) : null),
    [schedule, savedSchedule, nextCheck, valid],
  )
  const updateTime = (index: number, value: string) =>
    onChange({ times: schedule.times.map((time, timeIndex) => (timeIndex === index ? value : time)) })
  const removeTime = (index: number) =>
    onChange({ times: schedule.times.filter((_time, timeIndex) => timeIndex !== index) })
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className={subheading}>Scheduled scans</h3>
        <Button variant="outline" onClick={onRunNow} disabled={disabled}>
          Run now
        </Button>
      </div>
      <ToggleRow
        label="Automatic scans"
        hint="Manual scans remain available at any time"
        checked={schedule.enabled}
        onChange={enabled => onChange({ enabled })}
      />
      {schedule.enabled && (
        <div className="grid gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-ink">Schedule</span>
            <select
              className={cx(control, 'w-full bg-canvas-soft')}
              value={schedule.mode}
              onChange={event =>
                onChange({
                  mode: event.target.value as ScanSchedule['mode'],
                  timezone:
                    schedule.mode === 'interval' ? Intl.DateTimeFormat().resolvedOptions().timeZone : schedule.timezone,
                })
              }
            >
              <option value="interval">At a regular interval</option>
              <option value="daily">Daily at selected times</option>
              <option value="weekly">On selected weekdays</option>
            </select>
          </label>
          {schedule.mode === 'interval' ? (
            <fieldset className="min-w-0 border-0 p-0">
              <legend className="mb-2 p-0 text-xs font-semibold text-ink">Run every</legend>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2">
                  <Input
                    className="no-spinner w-20 bg-canvas-soft"
                    type="number"
                    min="0"
                    value={Math.floor(schedule.interval_minutes / 60)}
                    onChange={event =>
                      onChange({ interval_minutes: Number(event.target.value) * 60 + (schedule.interval_minutes % 60) })
                    }
                  />
                  <span className="text-xs font-semibold text-ink">hours</span>
                </label>
                <label className="flex items-center gap-2">
                  <Input
                    className="no-spinner w-20 bg-canvas-soft"
                    type="number"
                    min="0"
                    max="59"
                    value={schedule.interval_minutes % 60}
                    onChange={event =>
                      onChange({
                        interval_minutes: Math.floor(schedule.interval_minutes / 60) * 60 + Number(event.target.value),
                      })
                    }
                  />
                  <span className="text-xs font-semibold text-ink">minutes</span>
                </label>
              </div>
            </fieldset>
          ) : (
            <>
              <fieldset className="min-w-0 border-0 p-0">
                <legend className="mb-2 p-0 text-xs font-semibold text-ink">Run at</legend>
                <div className="space-y-2">
                  {schedule.times.map((time, index) => (
                    // Keyed by position alone: a key holding the time would replace the input, and lose focus and
                    // the cursor, on every keystroke in it.
                    <div className="flex gap-2" key={index}>
                      <Input
                        aria-label="Scan time"
                        className="flex-1 bg-canvas-soft"
                        type="time"
                        value={time}
                        onChange={event => updateTime(index, event.target.value)}
                      />
                      {schedule.times.length > 1 && (
                        <button
                          type="button"
                          className={cx(buttonBase, 'border-line px-3 text-muted')}
                          aria-label={`Remove ${time}`}
                          onClick={() => removeTime(index)}
                        >
                          <Icon name="close" size={15} />
                        </button>
                      )}
                    </div>
                  ))}
                  <Button onClick={() => onChange({ times: [...schedule.times, '12:00'] })}>Add time</Button>
                </div>
              </fieldset>
              {schedule.mode === 'weekly' && (
                <fieldset className="min-w-0 border-0 p-0">
                  <legend className="mb-2 p-0 text-xs font-semibold text-ink">Weekdays</legend>
                  <ToggleGroup
                    type="multiple"
                    aria-label="Weekdays"
                    value={schedule.weekdays.map(String)}
                    onValueChange={days => onChange({ weekdays: days.map(Number).sort((a, b) => a - b) })}
                    className="flex flex-wrap gap-2"
                  >
                    {WEEKDAYS.map((label, day) => (
                      <ToggleGroupItem
                        key={label}
                        value={String(day)}
                        className={cx(
                          buttonBase,
                          'px-3 py-2 hover:border-accent',
                          schedule.weekdays.includes(day)
                            ? 'border-accent bg-accent/15 text-accent-bright'
                            : 'border-line bg-panel text-ink',
                        )}
                      >
                        {label}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </fieldset>
              )}
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-ink">Timezone</span>
                <Input
                  className="w-full bg-canvas-soft"
                  value={schedule.timezone}
                  onChange={event => onChange({ timezone: event.target.value })}
                  placeholder="America/New_York"
                />
              </label>
            </>
          )}
          {errors.map(error => (
            <p key={error} className="text-xs font-bold text-bad">
              {error}
            </p>
          ))}
          {nextScan && (
            <p className="rounded-lg border border-accent/20 bg-accent/8 px-3 py-2 text-xs text-accent-bright">
              <strong>{nextScan.edited ? 'Next scan preview:' : 'Next scan:'}</strong> {nextScan.time}
            </p>
          )}
          {nextCheck && nextScan?.edited !== false && (
            <p className="text-xs text-muted">Saved schedule: {formatLocaleDateTime(nextCheck * 1000)}</p>
          )}
        </div>
      )}
    </div>
  )
}
