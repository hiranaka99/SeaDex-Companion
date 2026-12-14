/**
 * What the usage Worker (Cloudflare Workers with D1) does; `worker.ts` hands it every request and the cron trigger.
 * It accepts the anonymous usage reports installs of the apps in `apps.ts` send (`POST /v1/<app>/reports`, and
 * `POST /v1/reports` for SeaDex Companion), keeps one row per app and install and one per app, install and day it
 * reported (`schema.sql`), answers aggregate counts to whoever holds `STATS_TOKEN` (`GET /v1/stats?app=<app>`),
 * and serves the dashboard that reads them (`dashboard/`). It stores no address, time of day or header, only
 * calendar days and the report's own fields.
 */
import { APP_ID_PATTERN, LEGACY_REPORT_APP, USAGE_APPS, type FieldDisplay, type UsageApp } from './apps.js'

/** The parts of Cloudflare's D1 binding this Worker uses. */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  run(): Promise<unknown>
  all<Row = Record<string, unknown>>(): Promise<{ results: Row[] }>
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement
  batch<Row = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<{ results: Row[] }[]>
}
interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>
}
interface Fetcher {
  fetch(request: Request): Promise<Response>
}
export interface Env {
  DB: D1Database
  /** Declared in `wrangler.toml`; absent in a local run without it. */
  REPORT_LIMIT?: RateLimit
  /** A long random secret (`wrangler secret put STATS_TOKEN`). Without it the stats route does not exist. */
  STATS_TOKEN?: string
  /** The dashboard's files (`[assets]` in `wrangler.toml`). */
  ASSETS?: Fetcher
}

const MAX_BODY_BYTES = 4096
const RETENTION_DAYS = 400
/** Breakdowns cover installs seen in the last 30 days. */
const BREAKDOWN_DAYS = 30
const DAILY_SERIES_DAYS = 90

/**
 * Every answer, the dashboard's files included, may load only this Worker's own scripts, styles and data, and may
 * not be framed.
 */
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

const MS_PER_DAY = 24 * 60 * 60 * 1000
/** The UTC calendar day `days` before `now`, as `YYYY-MM-DD`. */
const dayOf = (now: Date, days = 0): string => new Date(now.getTime() - days * MS_PER_DAY).toISOString().slice(0, 10)

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
const empty = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } })

function withSecurityHeaders(response: Response): Response {
  const secured = new Response(response.body, response)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) secured.headers.set(name, value)
  return secured
}

async function receiveReport(request: Request, env: Env, app: UsageApp, now: Date): Promise<Response> {
  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) return empty(413)
  // The address only counts against the limit; it is not stored or logged.
  const address = request.headers.get('CF-Connecting-IP') || 'unknown'
  if (env.REPORT_LIMIT && !(await env.REPORT_LIMIT.limit({ key: address })).success) return empty(429)
  const body = await request.arrayBuffer()
  if (body.byteLength > MAX_BODY_BYTES) return empty(413)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(body))
  } catch {
    return empty(400)
  }
  const report = app.parse(parsed)
  if (!report) return empty(400)
  const day = dayOf(now)
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO installs (app, install_id, first_seen, last_seen, report) VALUES (?1, ?2, ?3, ?3, ?4)
       ON CONFLICT (app, install_id) DO UPDATE SET last_seen = excluded.last_seen, report = excluded.report`,
    ).bind(app.id, report.installId, day, JSON.stringify(report.details)),
    env.DB.prepare(
      `INSERT INTO active_days (app, day, install_id, version) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (app, day, install_id) DO UPDATE SET version = excluded.version`,
    ).bind(app.id, day, report.installId, report.version),
  ])
  return empty(204)
}

/** Compares in time that does not depend on where the strings first differ. */
function sameSecret(given: string, expected: string): boolean {
  let difference = given.length ^ expected.length
  for (let index = 0; index < expected.length; index++)
    difference |= (given.charCodeAt(index) || 0) ^ expected.charCodeAt(index)
  return difference === 0
}

export interface UsageStats {
  /** The app these counts are for, and every app there are counts for. */
  app: { id: string; name: string }
  apps: { id: string; name: string }[]
  day: string
  /** Installs that reported on this UTC day, and in the 7 and 30 days up to it. */
  active: { today: number; last_7_days: number; last_30_days: number }
  /** Installs seen in the last 400 days, and those first seen in the last 30. */
  installs: { total: number; new_last_30_days: number }
  /** How the dashboard shows each field, in the app's order. */
  fields: FieldDisplay[]
  /** For installs seen in the last 30 days: how many report each value of each field, as of their latest report. */
  breakdown: Record<string, Record<string, number>>
  /** Installs that reported on each of the last 90 days, for the days any did. */
  daily: { day: string; installs: number }[]
}

async function stats(request: Request, env: Env, apps: readonly UsageApp[], now: Date): Promise<Response> {
  if (!env.STATS_TOKEN) return empty(404)
  const given = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  if (!sameSecret(given, env.STATS_TOKEN)) return empty(401, { 'WWW-Authenticate': 'Bearer' })
  const requested = new URL(request.url).searchParams.get('app')
  const app = requested ? apps.find(candidate => candidate.id === requested) : apps[0]
  if (!app) return json(404, { error: 'Unknown app' })
  const recent = dayOf(now, BREAKDOWN_DAYS - 1)
  const activeSince = (days: number) =>
    env.DB.prepare('SELECT COUNT(DISTINCT install_id) AS count FROM active_days WHERE app = ?1 AND day >= ?2').bind(
      app.id,
      dayOf(now, days - 1),
    )
  const [day, week, month, total, fresh, daily, ...breakdowns] = await env.DB.batch([
    activeSince(1),
    activeSince(7),
    activeSince(BREAKDOWN_DAYS),
    env.DB.prepare('SELECT COUNT(*) AS count FROM installs WHERE app = ?1').bind(app.id),
    env.DB.prepare('SELECT COUNT(*) AS count FROM installs WHERE app = ?1 AND first_seen >= ?2').bind(app.id, recent),
    env.DB.prepare(
      'SELECT day, COUNT(*) AS installs FROM active_days WHERE app = ?1 AND day >= ?2 GROUP BY day ORDER BY day',
    ).bind(app.id, dayOf(now, DAILY_SERIES_DAYS - 1)),
    // A boolean reads back from JSON as 1 or 0, so its JSON type names it instead.
    ...app.fields.map(field =>
      env.DB.prepare(
        `SELECT CASE json_type(report, ?1) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false'
           ELSE CAST(json_extract(report, ?1) AS TEXT) END AS value, COUNT(*) AS count
         FROM installs WHERE app = ?2 AND last_seen >= ?3 GROUP BY value ORDER BY count DESC, value`,
      ).bind(`$.${field.key}`, app.id, recent),
    ),
  ])
  const count = (result: { results: Record<string, unknown>[] }) => Number(result.results[0]?.count ?? 0)
  const body: UsageStats = {
    app: { id: app.id, name: app.name },
    apps: apps.map(({ id, name }) => ({ id, name })),
    day: dayOf(now),
    active: { today: count(day), last_7_days: count(week), last_30_days: count(month) },
    installs: { total: count(total), new_last_30_days: count(fresh) },
    fields: app.fields.map(field => ({ ...field })),
    breakdown: Object.fromEntries(
      app.fields.map((field, index) => [
        field.key,
        Object.fromEntries(breakdowns[index].results.map(row => [String(row.value), Number(row.count)])),
      ]),
    ),
    daily: daily.results.map(row => ({ day: String(row.day), installs: Number(row.installs) })),
  }
  return json(200, body)
}

/** The app a report address names: `/v1/reports` (SeaDex Companion) or `/v1/<app>/reports`. */
function reportApp(pathname: string, apps: readonly UsageApp[]): UsageApp | null | undefined {
  if (pathname === '/v1/reports') return apps.find(app => app.id === LEGACY_REPORT_APP) ?? null
  const id = /^\/v1\/([^/]+)\/reports$/.exec(pathname)?.[1]
  if (id === undefined) return undefined
  return (APP_ID_PATTERN.test(id) && apps.find(app => app.id === id)) || null
}

async function route(request: Request, env: Env, now: Date, apps: readonly UsageApp[]): Promise<Response> {
  const { pathname } = new URL(request.url)
  const app = reportApp(pathname, apps)
  if (app === null) return empty(404)
  if (app) return request.method === 'POST' ? receiveReport(request, env, app, now) : empty(405, { Allow: 'POST' })
  if (pathname === '/v1/stats')
    return request.method === 'GET' ? stats(request, env, apps, now) : empty(405, { Allow: 'GET' })
  if (pathname.startsWith('/v1/')) return empty(404)
  if (env.ASSETS && (request.method === 'GET' || request.method === 'HEAD')) return env.ASSETS.fetch(request)
  return empty(404)
}

/** Answers one request; `now` is the Worker's clock, never the reporter's. */
export async function handleRequest(
  request: Request,
  env: Env,
  now = new Date(),
  apps: readonly UsageApp[] = USAGE_APPS,
): Promise<Response> {
  return withSecurityHeaders(await route(request, env, now, apps))
}

/** Deletes the days, and the installs, not seen in the last 400 days. Runs daily from the cron trigger. */
export async function prune(env: Env, now = new Date()): Promise<void> {
  const cutoff = dayOf(now, RETENTION_DAYS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM active_days WHERE day < ?1').bind(cutoff),
    env.DB.prepare('DELETE FROM installs WHERE last_seen < ?1').bind(cutoff),
  ])
}
