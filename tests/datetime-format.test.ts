import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_DATETIME_FORMAT,
  formatDateTime,
  formatLocaleDateTime,
  formatLocaleTime,
  isValidDateTimeFormat,
  isValidTimeZone,
  parseTimestamp,
} from '../shared/datetime-format.js'
import { displayDateTime, displayDateTimeMinutes, displayTimeAgo, setDateTimeFormat } from '../frontend/src/datetime.js'
import { scanTimes } from '../frontend/src/history.js'
import { nextScanTime } from '../shared/scan-schedule.js'
import { applyConfigUpdate, DEFAULT_CONFIG } from '../server/config.js'

const sample = new Date(2026, 10, 21, 18, 40, 29)

test('custom patterns render dates with the user’s separators and widths', () => {
  assert.equal(formatDateTime(sample, 'DD.MM.YYYY HH:mm:ss'), '21.11.2026 18:40:29')
  assert.equal(formatDateTime(sample, 'D.M.YY H:mm'), '21.11.26 18:40')
  assert.equal(
    formatDateTime(sample, 'YYYY/MM/DD HH:mm'),
    ['2026', '11', '21'].join(String.fromCharCode(47)) + ' 18:40',
  )
  assert.equal(formatDateTime(sample, 'DD-MM-YYYY'), '21-11-2026')
})

test('a single Y in a date format prints the full year', () => {
  const format = applyConfigUpdate(DEFAULT_CONFIG, { datetime_format: 'D.M.Y HH:mm' }).datetime_format
  assert.equal(formatDateTime(sample, format), '21.11.2026 18:40')
})

test('format validation accepts token patterns and rejects prose', () => {
  assert.ok(isValidDateTimeFormat('DD.MM.YYYY HH:mm:ss'))
  assert.ok(isValidDateTimeFormat('YYYY-MM-DD HH:mm'))
  assert.ok(isValidDateTimeFormat('DD/MM/YYYY'))
  assert.ok(!isValidDateTimeFormat(''))
  assert.ok(!isValidDateTimeFormat('today'))
  assert.ok(!isValidDateTimeFormat('YYYY-MM-DD HH:mm:ss (local)'))
  assert.ok(!isValidDateTimeFormat(42))
})

test('stored timestamps parse in both server-local and ISO forms', () => {
  assert.equal(parseTimestamp('2026-11-21 18:40:29')?.getTime(), sample.getTime())
  assert.equal(parseTimestamp('just now'), null)
  assert.equal(parseTimestamp(null), null)
})

test('configuration accepts, resets, and rejects date-time formats', () => {
  assert.equal(
    applyConfigUpdate(DEFAULT_CONFIG, { datetime_format: 'DD.MM.YYYY HH:mm:ss' }).datetime_format,
    'DD.MM.YYYY HH:mm:ss',
  )
  assert.equal(
    applyConfigUpdate({ ...DEFAULT_CONFIG, datetime_format: 'DD.MM.YYYY HH:mm:ss' }, { datetime_format: '  ' })
      .datetime_format,
    DEFAULT_DATETIME_FORMAT,
  )
  assert.equal(
    applyConfigUpdate({ ...DEFAULT_CONFIG, datetime_format: 'DD.MM.YYYY HH:mm:ss' }, {}).datetime_format,
    'DD.MM.YYYY HH:mm:ss',
  )
  assert.throws(() => applyConfigUpdate(DEFAULT_CONFIG, { datetime_format: 'next week maybe' }), /datetime_format/)
})

function countFormatters(run: () => void): number {
  const original = Intl.DateTimeFormat
  const localeMethods = ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'] as const
  const originalMethods = localeMethods.map(name => Date.prototype[name])
  let constructed = 0
  localeMethods.forEach((name, index) => {
    const method = originalMethods[index]
    Date.prototype[name] = function (this: Date, ...args: Parameters<Date['toLocaleString']>) {
      constructed++
      return method.apply(this, args)
    }
  })
  const counting = new Proxy(original, {
    construct(target, args, newTarget) {
      constructed++
      return Reflect.construct(target, args, newTarget)
    },
    apply(target, thisArg, args) {
      constructed++
      return Reflect.apply(target, thisArg, args)
    },
  })
  Intl.DateTimeFormat = counting
  try {
    run()
  } finally {
    Intl.DateTimeFormat = original
    localeMethods.forEach((name, index) => (Date.prototype[name] = originalMethods[index]))
  }
  return constructed
}

const instants = [sample, new Date(2026, 0, 5, 3, 7, 9), new Date(1999, 11, 31, 23, 59, 59)]

test('locale date-time formatting renders exactly what toLocaleString did, from cached formatters', () => {
  for (const date of instants) {
    assert.equal(formatLocaleDateTime(date), date.toLocaleString())
    assert.equal(formatLocaleDateTime(date.getTime()), date.toLocaleString())
    assert.equal(formatLocaleTime(date), date.toLocaleTimeString())
    const preview = { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/St_Johns' } as const
    assert.equal(formatLocaleDateTime(date, preview), date.toLocaleString(undefined, preview))
  }
  const constructed = countFormatters(() => {
    for (let round = 0; round < 50; round++)
      for (const date of instants) {
        formatLocaleDateTime(date)
        formatLocaleTime(date)
        formatLocaleDateTime(date, { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/St_Johns' })
      }
  })
  assert.equal(constructed, 0)
})

test('time zone validation accepts IANA zones, rejects others, and answers repeats from its cache', () => {
  assert.equal(isValidTimeZone('Pacific/Chatham'), true)
  assert.equal(isValidTimeZone('UTC'), true)
  assert.equal(isValidTimeZone('Mars/Olympus_Mons'), false)
  assert.equal(isValidTimeZone(''), false)
  let answers: boolean[] = []
  const constructed = countFormatters(() => {
    answers = [isValidTimeZone('Pacific/Chatham'), isValidTimeZone('Mars/Olympus_Mons')]
  })
  assert.deepEqual(answers, [true, false])
  assert.equal(constructed, 0)
})

test('minute-precision timestamps drop the seconds of whichever format is set', () => {
  const stored = '2026-11-21 18:40:29'
  const cases: [string | null, string, string][] = [
    [null, '2026-11-21 18:40:29', '2026-11-21 18:40'],
    ['DD.MM.YYYY HH:mm:ss', '21.11.2026 18:40:29', '21.11.2026 18:40'],
    ['YYYY-MM-DD HH.mm.ss', '2026-11-21 18.40.29', '2026-11-21 18.40'],
    ['D.M.YY H:mm', '21.11.26 18:40', '21.11.26 18:40'],
    ['YYYY-MM-DD HH-mm-ss', '2026-11-21 18-40-29', '2026-11-21 18-40'],
    ['HH mm ss', '18 40 29', '18 40'],
    ['HH:mm:ss DD.MM.YYYY', '18:40:29 21.11.2026', '18:40 21.11.2026'],
    ['ss:mm:HH', '29:40:18', '40:18'],
    ['HH-ssDD', '18-2921', '18-21'],
    ['[HH:mm:ss] DD/MM', '[18:40:29] 21/11', '[18:40] 21/11'],
    ['DD (ss:mm)', '21 (29:40)', '21 (40)'],
    ['HH:mm (ss)', '18:40 (29)', '18:40'],
    ['HH:mm (ss) DD.MM', '18:40 (29) 21.11', '18:40 21.11'],
    ['(ss)', '(29)', '(29)'],
    ['ss', '29', '29'],
    ['next week maybe', '2026-11-21 18:40:29', '2026-11-21 18:40'],
  ]
  try {
    for (const [format, full, minutes] of cases) {
      setDateTimeFormat(format)
      assert.equal(displayDateTime(stored), full, `${format} in full`)
      assert.equal(displayDateTimeMinutes(stored), minutes, `${format} to the minute`)
      assert.equal(displayTimeAgo(stored, sample.getTime() + 30 * 86_400_000), minutes, `${format} a month later`)
    }
    assert.equal(displayDateTimeMinutes('not a date'), 'not a date')
  } finally {
    setDateTimeFormat(null)
  }
})

test('scan history day labels and times read as before and reuse cached formatters', () => {
  const now = new Date(2026, 10, 30, 12, 0, 0)
  const scans = ['2026-11-21 18:40:29', '2025-03-04 07:05:00', '2026-11-30 09:15:00']
  const expected = scans.map(runAt => {
    const date = parseTimestamp(runAt)!
    return {
      time: date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
      dayLabel:
        runAt === '2026-11-30 09:15:00'
          ? 'Today'
          : date.toLocaleDateString(undefined, {
              weekday: 'short',
              day: 'numeric',
              month: 'short',
              ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
            }),
    }
  })
  const read = () => scans.map(runAt => scanTimes(runAt, now)).map(({ time, dayLabel }) => ({ time, dayLabel }))
  assert.deepEqual(read(), expected)
  assert.equal(
    countFormatters(() => {
      for (let round = 0; round < 50; round++) read()
    }),
    0,
  )
})

test('the next scheduled scan time reuses one formatter per time zone', () => {
  const schedule = {
    enabled: true,
    mode: 'daily' as const,
    interval_minutes: 60,
    times: ['03:30'],
    weekdays: [],
    timezone: 'Asia/Kolkata',
  }
  const after = Date.UTC(2026, 10, 21, 12, 0, 0)
  assert.equal(nextScanTime(schedule, after), Date.UTC(2026, 10, 21, 22, 0, 0))
  assert.equal(
    countFormatters(() => {
      for (let round = 0; round < 20; round++) nextScanTime(schedule, after + round * 60_000)
    }),
    0,
  )
})
