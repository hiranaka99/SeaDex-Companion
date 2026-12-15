import type { ScanSchedule } from './types'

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

export function timeUntilCheck(nextCheck: number | null): string | null {
  if (!nextCheck) return null
  return duration(Math.max(0, Math.round((nextCheck - Date.now() / 1000) / 60)), ' min')
}
