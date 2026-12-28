import { formatLocaleDateTime, isValidTimeZone } from '../../shared/datetime-format.js'
import { nextScanTime } from '../../shared/scan-schedule.js'
import type { ScanSchedule } from './types.js'
import { sameValues } from './utils.js'

export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function duration(totalMinutes: number, minuteUnit: string): string {
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (!hours) return `${minutes}${minuteUnit}`
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`
}

export function describeSchedule(schedule: ScanSchedule | undefined): string | null {
  if (!schedule?.enabled) return null
  if (schedule.mode === 'interval') return `Every ${duration(schedule.interval_minutes, 'm')}`
  const days = schedule.mode === 'daily' ? 'Daily' : schedule.weekdays.map(day => WEEKDAYS[day]).join(', ')
  return `${days} at ${schedule.times.join(', ')} ${schedule.timezone}`
}

const timing = (schedule: ScanSchedule): readonly unknown[] => {
  const { enabled, mode, interval_minutes: minutes, times, weekdays, timezone } = schedule
  if (mode === 'interval') return [enabled, mode, minutes]
  return [enabled, mode, times.join(','), timezone, ...(mode === 'weekly' ? weekdays : [])]
}

/**
 * The next scan of a schedule as edited, or as saved where its timing is unchanged: the server's own time, since an
 * interval counts from the last scan.
 */
export function nextScanLine(
  schedule: ScanSchedule,
  saved: ScanSchedule,
  nextCheck: number | null,
  now = Date.now(),
): { edited: boolean; time: string } | null {
  const edited = !sameValues(timing(schedule), timing(saved))
  try {
    const next = edited ? nextScanTime(schedule, now) : nextCheck && nextCheck * 1000
    if (!next) return null
    const time = formatLocaleDateTime(next, {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: schedule.mode === 'interval' ? undefined : schedule.timezone,
    })
    return { edited, time }
  } catch {
    return null
  }
}

export function timeUntilCheck(nextCheck: number | null): string | null {
  if (!nextCheck) return null
  return duration(Math.max(0, Math.round((nextCheck - Date.now() / 1000) / 60)), ' min')
}

export function scheduleErrors(schedule: ScanSchedule): string[] {
  const errors: string[] = []
  if (!schedule.enabled) return errors
  if (schedule.mode === 'interval' && schedule.interval_minutes < 5) errors.push('Interval must be at least 5 minutes')
  if (schedule.mode === 'interval' && schedule.interval_minutes > 525_600)
    errors.push('Interval must be at most 8,760 hours')
  if (schedule.mode !== 'interval' && schedule.times.length === 0) errors.push('Add at least one time')
  if (schedule.mode !== 'interval' && schedule.times.includes('')) errors.push('Enter every scan time or remove it')
  else if (schedule.mode !== 'interval' && new Set(schedule.times).size !== schedule.times.length)
    errors.push('Scheduled times must be unique')
  if (schedule.mode === 'weekly' && schedule.weekdays.length === 0) errors.push('Select at least one weekday')
  if (schedule.mode !== 'interval' && !isValidTimeZone(schedule.timezone)) errors.push('Enter a valid IANA timezone')
  return errors
}
