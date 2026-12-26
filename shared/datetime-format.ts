export const DEFAULT_DATETIME_FORMAT = 'YYYY-MM-DD HH:mm:ss'

const TOKEN_PATTERN = /YYYY|MM|DD|HH|mm|ss|YY|Y|M|D|H|m|s/g

export function isValidDateTimeFormat(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string') return false
  const trimmed = pattern.trim()
  if (!trimmed || trimmed.length > 32) return false
  const withoutTokens = trimmed.replace(TOKEN_PATTERN, '')
  return trimmed !== withoutTokens && /^[\s.,:/\-–—_·()[\]]*$/.test(withoutTokens)
}

export function formatDateTime(date: Date, pattern: string): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')
  const parts: Record<string, string> = {
    YYYY: pad(date.getFullYear(), 4),
    YY: pad(date.getFullYear() % 100),
    Y: String(date.getFullYear()),
    MM: pad(date.getMonth() + 1),
    M: String(date.getMonth() + 1),
    DD: pad(date.getDate()),
    D: String(date.getDate()),
    HH: pad(date.getHours()),
    H: String(date.getHours()),
    mm: pad(date.getMinutes()),
    m: String(date.getMinutes()),
    ss: pad(date.getSeconds()),
    s: String(date.getSeconds()),
  }
  return pattern.replace(TOKEN_PATTERN, token => parts[token])
}

export function parseTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? new Date(value.replace(' ', 'T')) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const CACHE_LIMIT = 64
const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * A shared `Intl.DateTimeFormat` for these options. Building one is costly, so renders and repeated
 * calculations reuse the same instance instead of constructing a new formatter every time.
 */
export function cachedDateTimeFormat(options: Intl.DateTimeFormatOptions = {}, locale?: string): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${JSON.stringify(options)}`
  let formatter = formatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    if (formatters.size >= CACHE_LIMIT) formatters.delete(formatters.keys().next().value as string)
    formatters.set(key, formatter)
  }
  return formatter
}

const LOCALE_DATE_TIME: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
}

const LOCALE_TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: 'numeric', second: 'numeric' }

export function formatLocaleDateTime(
  date: Date | number,
  options: Intl.DateTimeFormatOptions = LOCALE_DATE_TIME,
): string {
  return cachedDateTimeFormat(options).format(date)
}

export function formatLocaleTime(date: Date | number): string {
  return formatLocaleDateTime(date, LOCALE_TIME)
}

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}
