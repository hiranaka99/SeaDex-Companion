/**
 * User-configurable date & time display format.
 *
 * Stored timestamps stay canonical ("YYYY-MM-DD HH:mm:ss" server-local, ISO
 * elsewhere); only rendering is customized. Supported tokens:
 * YYYY YY MM M DD D HH H mm m ss s — any other characters are literal text.
 */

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
  return pattern.replace(TOKEN_PATTERN, token => parts[token] ?? token)
}

/**
 * Parses the timestamps the app renders: server-local "YYYY-MM-DD HH:mm:ss"
 * (scan times, history) and ISO 8601 (change detection). Returns null for
 * values that are not timestamps so callers can fall back to raw text.
 */
export function parseTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? new Date(value.replace(' ', 'T')) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** Most formatters and time zones a cache keeps; the oldest entry goes first once it is full. */
const CACHE_LIMIT = 64

function remember<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string)
  cache.set(key, value)
  return value
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * A shared `Intl.DateTimeFormat` for these options. Building one is costly, so renders and repeated
 * calculations reuse the same instance instead of constructing a new formatter every time.
 */
export function cachedDateTimeFormat(options: Intl.DateTimeFormatOptions = {}, locale?: string): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${JSON.stringify(options)}`
  return formatters.get(key) ?? remember(formatters, key, new Intl.DateTimeFormat(locale, options))
}

/** The fields `Date.prototype.toLocaleString()` shows when it is given no options. */
const LOCALE_DATE_TIME: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
}

/** The fields `Date.prototype.toLocaleTimeString()` shows when it is given no options. */
const LOCALE_TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: 'numeric', second: 'numeric' }

/**
 * Formats like `date.toLocaleString(undefined, options)` (with no options, like `toLocaleString()`), from a
 * cached formatter. Options must name the fields to show, as `toLocaleDateString` and `toLocaleTimeString`
 * calls do.
 */
export function formatLocaleDateTime(
  date: Date | number,
  options: Intl.DateTimeFormatOptions = LOCALE_DATE_TIME,
): string {
  return cachedDateTimeFormat(options).format(date)
}

/** Formats like `date.toLocaleTimeString()`, from a cached formatter. */
export function formatLocaleTime(date: Date | number): string {
  return formatLocaleDateTime(date, LOCALE_TIME)
}

const timeZones = new Map<string, boolean>()

/** Whether `zone` names an IANA time zone the runtime knows; answers for a zone already checked come from a cache. */
export function isValidTimeZone(zone: string): boolean {
  const known = timeZones.get(zone)
  if (known !== undefined) return known
  let valid = true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
  } catch {
    valid = false
  }
  return remember(timeZones, zone, valid)
}
