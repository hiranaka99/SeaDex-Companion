// The usage dashboard: reads `/v1/stats` with the stats token and draws it. It knows no app: the stats name the app,
// the other apps, and how each field is shown. Every name and value from the stats is written with textContent.

const TOKEN_KEY = 'usage-stats-token'
const DAILY_DAYS = 90
const MAX_ROWS = 8
const SVG = 'http://www.w3.org/2000/svg'

const $ = id => document.getElementById(id)
const formatCount = new Intl.NumberFormat('en')
const formatCompact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const formatShare = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0 })
const formatTick = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const formatDay = new Intl.DateTimeFormat('en', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
})

/** The token is a per-device convenience: the page works without storage, asking for it on every visit. */
const savedToken = {
  read() {
    try {
      return localStorage.getItem(TOKEN_KEY) || ''
    } catch {
      return ''
    }
  },
  write(value) {
    try {
      localStorage.setItem(TOKEN_KEY, value)
    } catch {
      /* Storage unavailable: the token lasts until the page closes. */
    }
  },
  clear() {
    try {
      localStorage.removeItem(TOKEN_KEY)
    } catch {
      /* Nothing was stored. */
    }
  },
}

let token = savedToken.read()
let stats = null
let series = []

const count = value => (value >= 10_000 ? formatCompact.format(value) : formatCount.format(value))
const plural = (value, word) => `${formatCount.format(value)} ${word}${value === 1 ? '' : 's'}`
const dayDate = day => new Date(`${day}T00:00:00Z`)

function setStatus(message) {
  $('status').textContent = message
}

function showSignIn(message = '') {
  $('report').hidden = true
  $('sign-out').hidden = true
  $('app-picker').hidden = true
  $('app-name').textContent = ''
  $('sign-in').hidden = false
  $('sign-in-error').textContent = message
  setStatus('')
  $('token').focus()
}

async function load(app) {
  if (!token) {
    showSignIn()
    return
  }
  document.body.classList.add('loading')
  if (!stats) setStatus('Loading…')
  let response
  try {
    const query = app ? `?app=${encodeURIComponent(app)}` : ''
    // Cloudflare Access answers an expired sign-in with a redirect to its login page. Followed, that redirect
    // fails like a lost connection, so it is caught here and named instead.
    response = await fetch(`/v1/stats${query}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      redirect: 'manual',
    })
  } catch {
    document.body.classList.remove('loading')
    setStatus('Could not reach the usage server. Check the connection and reload.')
    return
  }
  document.body.classList.remove('loading')
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    setStatus('Your sign-in has expired. Reload the page to sign in again.')
    return
  }
  if (response.status === 401) {
    token = ''
    savedToken.clear()
    stats = null
    showSignIn('That token was not accepted.')
    return
  }
  if (response.status === 404 && app) {
    setAddressApp('')
    void load('')
    return
  }
  if (!response.ok) {
    setStatus(`The usage server answered HTTP ${response.status}. Reload to try again.`)
    return
  }
  stats = await response.json()
  setStatus('')
  render()
}

function setAddressApp(app) {
  const url = new URL(location.href)
  if (app) url.searchParams.set('app', app)
  else url.searchParams.delete('app')
  history.replaceState(null, '', url)
}

function render() {
  $('sign-in').hidden = true
  $('report').hidden = false
  $('sign-out').hidden = false
  document.title = `${stats.app.name} usage`
  $('app-name').textContent = `${stats.app.name} · counts as of ${formatDay.format(dayDate(stats.day))} (UTC)`
  renderAppPicker()
  $('kpi-month').textContent = count(stats.active.last_30_days)
  $('kpi-today').textContent = count(stats.active.today)
  $('kpi-week').textContent = count(stats.active.last_7_days)
  $('kpi-new').textContent = count(stats.installs.new_last_30_days)
  $('kpi-total').textContent = count(stats.installs.total)
  series = dailySeries(stats)
  renderDaily()
  renderDailyTable()
  renderBreakdowns()
}

function renderAppPicker() {
  const picker = $('app')
  picker.replaceChildren(
    ...stats.apps.map(app => {
      const option = document.createElement('option')
      option.value = app.id
      option.textContent = app.name
      return option
    }),
  )
  picker.value = stats.app.id
  // One app needs no switcher; its name is in the header.
  $('app-picker').hidden = stats.apps.length < 2
}

/** Every one of the last 90 days, with the days no install reported at zero. */
function dailySeries(data) {
  const known = new Map(data.daily.map(entry => [entry.day, entry.installs]))
  const end = dayDate(data.day).getTime()
  return Array.from({ length: DAILY_DAYS }, (_, index) => {
    const day = new Date(end - (DAILY_DAYS - 1 - index) * 86_400_000).toISOString().slice(0, 10)
    return { day, installs: known.get(day) ?? 0 }
  })
}

/** A step of 1, 2 or 5 times a power of ten, giving about four gridlines up to the largest value. */
function scale(max) {
  if (max <= 4) return { top: 4, step: 1 }
  const rough = max / 4
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map(factor => factor * power).find(candidate => candidate >= rough)
  return { top: Math.ceil(max / step) * step, step }
}

function svgElement(name, attributes = {}) {
  const element = document.createElementNS(SVG, name)
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value))
  return element
}

function renderDaily() {
  const host = $('daily')
  const width = Math.max(host.clientWidth, 280)
  const height = host.clientHeight || 240
  const margin = { top: 10, right: 12, bottom: 28, left: 40 }
  const plotWidth = width - margin.left - margin.right
  const plotHeight = height - margin.top - margin.bottom
  const max = Math.max(...series.map(entry => entry.installs))
  const { top, step } = scale(max)
  const x = index => margin.left + (series.length > 1 ? (index / (series.length - 1)) * plotWidth : plotWidth / 2)
  const y = value => margin.top + plotHeight - (value / top) * plotHeight

  const svg = svgElement('svg', {
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    tabindex: 0,
    'aria-label': `Active installs per day over the last ${DAILY_DAYS} days, from ${formatCount.format(
      Math.min(...series.map(entry => entry.installs)),
    )} to ${formatCount.format(max)}. Use the left and right arrow keys to read each day.`,
  })

  for (let value = 0; value <= top; value += step) {
    svg.append(
      svgElement('line', {
        class: value === 0 ? 'baseline' : 'gridline',
        x1: margin.left,
        x2: width - margin.right,
        y1: y(value),
        y2: y(value),
      }),
    )
    const label = svgElement('text', { class: 'tick', x: margin.left - 8, y: y(value) + 4, 'text-anchor': 'end' })
    label.textContent = count(value)
    svg.append(label)
  }

  // Dates on the first of each month, unless they would crowd the plot's edges.
  for (const [index, entry] of series.entries()) {
    if (!entry.day.endsWith('-01') || x(index) < margin.left + 20 || x(index) > width - margin.right - 20) continue
    const label = svgElement('text', { class: 'tick', x: x(index), y: height - 8, 'text-anchor': 'middle' })
    label.textContent = formatTick.format(dayDate(entry.day))
    svg.append(label)
  }

  const points = series.map((entry, index) => `${x(index).toFixed(1)},${y(entry.installs).toFixed(1)}`)
  svg.append(
    svgElement('path', {
      class: 'area',
      d: `M${x(0)},${y(0)} L${points.join(' L')} L${x(series.length - 1)},${y(0)} Z`,
    }),
    svgElement('path', { class: 'line', d: `M${points.join(' L')}` }),
  )

  const crosshair = svgElement('line', { class: 'crosshair', y1: margin.top, y2: margin.top + plotHeight })
  const marker = svgElement('circle', { class: 'marker', r: 4 })
  const hover = svgElement('g', { visibility: 'hidden' })
  hover.append(crosshair, marker)
  svg.append(hover)

  // The hit area is the whole plot: the crosshair snaps to the nearest day.
  const hitArea = svgElement('rect', {
    x: margin.left,
    y: margin.top,
    width: plotWidth,
    height: plotHeight,
    fill: 'transparent',
  })
  svg.append(hitArea)

  let active = -1
  const show = (index, anchor) => {
    active = Math.max(0, Math.min(series.length - 1, index))
    const entry = series[active]
    crosshair.setAttribute('x1', x(active))
    crosshair.setAttribute('x2', x(active))
    marker.setAttribute('cx', x(active))
    marker.setAttribute('cy', y(entry.installs))
    hover.setAttribute('visibility', 'visible')
    const box = svg.getBoundingClientRect()
    const scaleX = box.width / width
    showTooltip(
      anchor ?? { x: box.left + x(active) * scaleX, y: box.top + y(entry.installs) * (box.height / height) },
      plural(entry.installs, 'install'),
      formatDay.format(dayDate(entry.day)),
    )
  }
  const hide = () => {
    active = -1
    hover.setAttribute('visibility', 'hidden')
    hideTooltip()
  }
  hitArea.addEventListener('pointermove', event => {
    const box = svg.getBoundingClientRect()
    const local = ((event.clientX - box.left) / box.width) * width
    show(Math.round(((local - margin.left) / plotWidth) * (series.length - 1)), { x: event.clientX, y: event.clientY })
  })
  hitArea.addEventListener('pointerleave', hide)
  svg.addEventListener('blur', hide)
  svg.addEventListener('focus', () => show(series.length - 1))
  svg.addEventListener('keydown', event => {
    const moves = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }
    if (!(event.key in moves)) return
    event.preventDefault()
    const start = active < 0 ? series.length - 1 : active
    show(Number.isFinite(moves[event.key]) ? start + moves[event.key] : moves[event.key] < 0 ? 0 : series.length - 1)
  })

  host.replaceChildren(svg)
  if (max === 0) {
    const empty = document.createElement('p')
    empty.className = 'empty'
    empty.textContent = `No installs reported in the last ${DAILY_DAYS} days.`
    host.append(empty)
  }
}

function renderDailyTable() {
  $('daily-table').replaceChildren(
    ...series
      .filter(entry => entry.installs > 0)
      .reverse()
      .map(entry => {
        const row = document.createElement('tr')
        const day = document.createElement('td')
        day.textContent = formatDay.format(dayDate(entry.day))
        const installs = document.createElement('td')
        installs.className = 'num'
        installs.textContent = formatCount.format(entry.installs)
        row.append(day, installs)
        return row
      }),
  )
}

/** The name a field's value is shown with. */
function valueName(field, value) {
  if (field.values && value in field.values) return field.values[value]
  if (value === 'true') return 'Yes'
  if (value === 'false') return 'No'
  if (value === 'null') return 'Not reported'
  return value
}

/** One row of a meter list: name, bar and figure, with the whole reading in its tooltip and accessible name. */
function meter({ name, share, figure, detail }) {
  const row = document.createElement('li')
  row.className = 'meter'
  row.tabIndex = 0
  row.setAttribute('aria-label', `${name}: ${detail}`)
  const label = document.createElement('span')
  label.className = 'name'
  label.textContent = name
  const track = document.createElement('span')
  track.className = 'track'
  const fill = document.createElement('span')
  fill.className = 'fill'
  fill.style.width = `${Math.max(0, Math.min(1, share)) * 100}%`
  track.append(fill)
  const value = document.createElement('span')
  value.className = 'figure'
  value.textContent = figure
  row.append(label, track, value)
  const reveal = anchor => showTooltip(anchor, figure, `${name} · ${detail}`)
  row.addEventListener('pointermove', event => reveal({ x: event.clientX, y: event.clientY }))
  row.addEventListener('pointerleave', hideTooltip)
  row.addEventListener('focus', () => {
    const box = track.getBoundingClientRect()
    reveal({ x: box.left + box.width / 2, y: box.top })
  })
  row.addEventListener('blur', hideTooltip)
  return row
}

function card(title, rows, emptyText) {
  const section = document.createElement('section')
  section.className = 'card'
  const heading = document.createElement('h3')
  heading.textContent = title
  section.append(heading)
  if (rows.length) {
    const list = document.createElement('ul')
    list.className = 'meters'
    list.append(...rows)
    section.append(list)
  } else {
    const none = document.createElement('p')
    none.className = 'none'
    none.textContent = emptyText
    section.append(none)
  }
  return section
}

/** Installs by value, ranked, or in the field's own order; a long tail folds into "Other". */
function categoryCard(field, counts) {
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0)
  const entries = Object.entries(counts)
  if (field.order) {
    const position = value => {
      const index = field.order.indexOf(value)
      return index < 0 ? field.order.length : index
    }
    entries.sort(([a, countA], [b, countB]) => position(a) - position(b) || countB - countA)
  } else entries.sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b))
  let named = entries.map(([value, installs]) => ({ name: valueName(field, value), installs }))
  if (!field.order && named.length > MAX_ROWS) {
    const rest = named.slice(MAX_ROWS - 1)
    named = [
      ...named.slice(0, MAX_ROWS - 1),
      { name: `${rest.length} others`, installs: rest.reduce((sum, entry) => sum + entry.installs, 0) },
    ]
  }
  const rows = named.map(({ name, installs }) =>
    meter({
      name,
      share: total ? installs / total : 0,
      figure: count(installs),
      detail: `${plural(installs, 'install')}, ${formatShare.format(total ? installs / total : 0)} of ${count(total)}`,
    }),
  )
  return card(field.label, rows, 'No installs in the last 30 days.')
}

/** Every flag of the app in one list: the share of installs with each one on. */
function flagsCard(fields) {
  const rows = []
  for (const field of fields) {
    const counts = stats.breakdown[field.key] || {}
    const on = counts.true || 0
    const total = Object.values(counts).reduce((sum, value) => sum + value, 0)
    if (!total) continue
    rows.push(
      meter({
        name: field.label,
        share: on / total,
        figure: formatShare.format(on / total),
        detail: `on for ${formatCount.format(on)} of ${plural(total, 'install')}`,
      }),
    )
  }
  return card('Features in use', rows, 'No installs in the last 30 days.')
}

function renderBreakdowns() {
  const flags = stats.fields.filter(field => field.kind === 'flag')
  const cards = stats.fields
    .filter(field => field.kind === 'category')
    .map(field => categoryCard(field, stats.breakdown[field.key] || {}))
  if (flags.length) cards.splice(Math.min(1, cards.length), 0, flagsCard(flags))
  $('breakdowns').replaceChildren(...cards)
}

function showTooltip(anchor, value, label) {
  const tooltip = $('tooltip')
  const strong = document.createElement('strong')
  strong.textContent = value
  const detail = document.createElement('span')
  detail.textContent = label
  tooltip.replaceChildren(strong, detail)
  tooltip.hidden = false
  const box = tooltip.getBoundingClientRect()
  const left = Math.min(Math.max(8, anchor.x + 14), window.innerWidth - box.width - 8)
  const top = anchor.y - box.height - 12 < 8 ? anchor.y + 16 : anchor.y - box.height - 12
  tooltip.style.left = `${left}px`
  tooltip.style.top = `${top}px`
}

function hideTooltip() {
  $('tooltip').hidden = true
}

$('sign-in').addEventListener('submit', event => {
  event.preventDefault()
  token = $('token').value.trim()
  if (!token) return
  if ($('remember').checked) savedToken.write(token)
  $('token').value = ''
  void load(new URL(location.href).searchParams.get('app') || '')
})

$('sign-out').addEventListener('click', () => {
  token = ''
  stats = null
  savedToken.clear()
  showSignIn()
})

$('app').addEventListener('change', event => {
  setAddressApp(event.target.value)
  void load(event.target.value)
})

let resizeFrame = 0
new ResizeObserver(() => {
  if (!stats) return
  cancelAnimationFrame(resizeFrame)
  resizeFrame = requestAnimationFrame(renderDaily)
}).observe($('daily'))

void load(new URL(location.href).searchParams.get('app') || '')
