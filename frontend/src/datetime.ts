import {
  DEFAULT_DATETIME_FORMAT,
  formatDateTime,
  isValidDateTimeFormat,
  parseTimestamp,
} from '../../shared/datetime-format.js'

let activeFormat = DEFAULT_DATETIME_FORMAT
let activeMinuteFormat = minuteFormat(DEFAULT_DATETIME_FORMAT)

function minuteFormat(format: string): string {
  return format.replace(/[:.]?s{1,2}/g, '') || format
}

export function setDateTimeFormat(format: string | undefined | null): void {
  activeFormat = format && isValidDateTimeFormat(format) ? format : DEFAULT_DATETIME_FORMAT
  activeMinuteFormat = minuteFormat(activeFormat)
}

export function currentDateTimeFormat(): string {
  return activeFormat
}

export function displayDateTime(value: string | null | undefined): string {
  const date = parseTimestamp(value)
  return date ? formatDateTime(date, activeFormat) : (value ?? '')
}

export function displayDateTimeMinutes(value: string | null | undefined): string {
  const date = parseTimestamp(value)
  return date ? formatDateTime(date, activeMinuteFormat) : (value ?? '')
}

export function displayTimeAgo(value: string | null | undefined, now = Date.now()): string {
  const date = parseTimestamp(value)
  if (!date) return value ?? ''
  const minutes = Math.round((now - date.getTime()) / 60_000)
  if (minutes < 0) return displayDateTimeMinutes(value)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days <= 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`
  return displayDateTimeMinutes(value)
}
