import {
  DEFAULT_DATETIME_FORMAT,
  formatDateTime,
  isValidDateTimeFormat,
  parseTimestamp,
} from '../../shared/datetime-format.js'

let activeFormat = DEFAULT_DATETIME_FORMAT
let activeMinuteFormat = minuteFormat(DEFAULT_DATETIME_FORMAT)

function withoutLeadingSeparators(text: string): string {
  return text.replace(/^[^()[\]]+/, '')
}

function withoutTrailingSeparators(text: string): string {
  return text.replace(/[^()[\]]+$/, '')
}

/** A valid format holds only tokens and separators, so whatever is not a token letter here is a separator. */
function minuteFormat(format: string): string {
  const minutes = format.replace(
    /([^YMDHms]*)s+([^YMDHms]*)/g,
    (seconds: string, before: string, after: string, at: number) => {
      const ends = at + seconds.length === format.length
      if (/[([]$/.test(before) && /^[)\]]/.test(after)) {
        before = before.slice(0, -1)
        after = after.slice(1) || (ends ? '' : ' ')
      }
      if (at === 0 || /[([]$/.test(before)) return before + withoutLeadingSeparators(after)
      return after || ends ? withoutTrailingSeparators(before) + after : before
    },
  )
  return minutes || format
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

/** Counts whole units that have passed, so an age never reads older than it is. */
export function displayTimeAgo(value: string | null | undefined, now = Date.now()): string {
  const date = parseTimestamp(value)
  if (!date) return value ?? ''
  const minutes = Math.floor((now - date.getTime()) / 60_000)
  if (minutes < 0) return displayDateTimeMinutes(value)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.floor(hours / 24)
  if (days <= 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`
  return displayDateTimeMinutes(value)
}
