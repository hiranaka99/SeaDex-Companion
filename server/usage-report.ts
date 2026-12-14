import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { configuredArrInstances } from '../shared/arr-instances.js'
import { errorMessage } from '../shared/errors.js'
import {
  USAGE_REPORT_SCHEMA,
  isInstallId,
  librarySizeBand,
  usageArch,
  usagePlatform,
  type UsageReport,
} from '../shared/usage-report.js'
import { readOnlyConfig } from './config.js'
import { committedTitleCount } from './current-results.js'
import { log } from './logging.js'
import { DATA_DIR } from './paths.js'
import { readJson, writeJsonAtomic } from './persistence.js'
import type { Config } from './types.js'
import { APP_VERSION, imageVersion, managed } from './updates.js'

/**
 * Where reports go: the usage Worker, in the usage-stats repository (see "Usage statistics" in
 * `docs/development.md`). Released installs keep sending here, so the address must never change. No report is sent
 * while it is empty.
 */
export const USAGE_REPORT_URL = 'https://usage.hiranet.de/v1/reports'
/** This install's random ID and when its last report was accepted. Removed when reports are turned off. */
export const USAGE_REPORT_FILE = join(DATA_DIR, 'usage_report.json')

const REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000
/** A server that restarts in a loop, or is started only to try it, sends nothing in its first minutes. */
const FIRST_CHECK_DELAY_MS = 10 * 60 * 1000
const CHECK_INTERVAL_MS = 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000

interface UsageState {
  install_id: string
  /** When the Worker last accepted a report, in milliseconds since the epoch. */
  last_report: number | null
}

/** What the running process knows about itself; everything else in a report comes from the configuration. */
export interface RunningFacts {
  version: string
  image_version: string
  docker: boolean
  arch: string
  platform: string
  node_major: number
  /** Titles the last finished scan found, one per library card rather than one per season. */
  titles: number
}

function runningFacts(): RunningFacts {
  return {
    version: APP_VERSION,
    image_version: imageVersion(),
    docker: managed(),
    arch: process.arch,
    platform: process.platform,
    node_major: Number(process.versions.node.split('.')[0]),
    titles: committedTitleCount(),
  }
}

/** `DO_NOT_TRACK` set to anything but `0` or `false` turns reports off, whatever the setting says. */
function doNotTrack(env: NodeJS.ProcessEnv): boolean {
  const value = String(env.DO_NOT_TRACK ?? '')
    .trim()
    .toLowerCase()
  return value !== '' && value !== '0' && value !== 'false'
}

/** Why no report may be sent, or null when one may. */
export function usageReportsOff(
  config: Pick<Config, 'send_usage_data'>,
  env: NodeJS.ProcessEnv = process.env,
  endpoint: string = USAGE_REPORT_URL,
): string | null {
  if (!config.send_usage_data) return 'turned off in Configuration'
  if (doNotTrack(env)) return 'DO_NOT_TRACK is set'
  if (!endpoint) return 'no endpoint is set'
  return null
}

/** The report for this install. It names which features are in use, never an address, name, key or title. */
export function buildUsageReport(
  config: Readonly<Config>,
  installId: string,
  facts: RunningFacts = runningFacts(),
): UsageReport {
  const instances = configuredArrInstances(config)
  return {
    schema: USAGE_REPORT_SCHEMA,
    install_id: installId,
    version: facts.version,
    image_version: facts.image_version,
    docker: facts.docker,
    arch: usageArch(facts.arch),
    platform: usagePlatform(facts.platform),
    node_major: facts.node_major,
    library_size: librarySizeBand(facts.titles),
    sonarr_instances: instances.filter(instance => instance.kind === 'sonarr').length,
    radarr_instances: instances.filter(instance => instance.kind === 'radarr').length,
    download_mode: config.download_mode,
    tracker_mode: config.tracker_mode,
    qbittorrent: Boolean(config.qbittorrent_url),
    sabnzbd: Boolean(config.sabnzbd_url && config.sabnzbd_key),
    prowlarr: Boolean(config.prowlarr_enabled && config.prowlarr_url && config.prowlarr_key),
    discord: Boolean(config.notify_enabled && config.webhook),
    scan_schedule: config.scan_schedule.enabled,
    arr_tags: config.arr_tags_enabled,
    unmonitor_best_owned: config.arr_unmonitor_best_owned,
  }
}

function readState(): UsageState | null {
  const stored = readJson<Partial<UsageState> | null>(USAGE_REPORT_FILE, null)
  if (!stored || !isInstallId(stored.install_id)) return null
  const last = stored.last_report
  return { install_id: stored.install_id, last_report: Number.isSafeInteger(last) ? (last as number) : null }
}

const writeState = (state: UsageState): void => writeJsonAtomic(USAGE_REPORT_FILE, state, true, 0o600)

/** Forgets this install's ID, so reports turned on again later come from a new one. */
function forgetInstall(reason: string): void {
  if (!existsSync(USAGE_REPORT_FILE)) return
  rmSync(USAGE_REPORT_FILE, { force: true })
  log('INFO', `Anonymous usage reports are off (${reason}); this install's usage ID was deleted`)
}

export type UsageReportOutcome = 'sent' | 'not_due' | 'off' | 'failed'

export interface UsageReportOptions {
  config?: Readonly<Config>
  endpoint?: string
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: number
  facts?: RunningFacts
}

/** A failure is logged once until a report gets through, so an install that cannot reach the Worker stays quiet. */
let failureLogged = false

/**
 * Sends this install's report when reports are on and none was accepted in the last 24 hours. Makes the install's
 * ID on first use and deletes it when reports are off. Never throws: a report that fails is tried again on the next
 * check.
 */
export async function reportUsage(options: UsageReportOptions = {}): Promise<UsageReportOutcome> {
  const endpoint = options.endpoint ?? USAGE_REPORT_URL
  const now = options.now ?? Date.now()
  try {
    const config = options.config ?? readOnlyConfig()
    const off = usageReportsOff(config, options.env ?? process.env, endpoint)
    if (off) {
      forgetInstall(off)
      return 'off'
    }
    let state = readState()
    if (!state) {
      state = { install_id: randomUUID(), last_report: null }
      writeState(state)
    }
    if (state.last_report !== null && now - state.last_report < REPORT_INTERVAL_MS && state.last_report <= now)
      return 'not_due'
    const report = buildUsageReport(config, state.install_id, options.facts)
    const response = await (options.fetch ?? fetch)(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': `SeaDex-Companion/${APP_VERSION}` },
      body: JSON.stringify(report),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    writeState({ install_id: state.install_id, last_report: now })
    failureLogged = false
    log('INFO', 'Sent the anonymous usage report; it can be turned off under Configuration → General')
    return 'sent'
  } catch (error) {
    if (!failureLogged) log('INFO', `Anonymous usage report not sent: ${errorMessage(error)}`)
    failureLogged = true
    return 'failed'
  }
}

/** Checks hourly, from 10 minutes after startup, whether a report is due. Stopped at shutdown. */
export function startUsageReports(): { stop(): void } {
  let running = false
  const check = () => {
    if (running) return
    running = true
    void reportUsage().finally(() => {
      running = false
    })
  }
  let interval: NodeJS.Timeout | undefined
  const first = setTimeout(() => {
    check()
    interval = setInterval(check, CHECK_INTERVAL_MS).unref()
  }, FIRST_CHECK_DELAY_MS).unref()
  return {
    stop() {
      clearTimeout(first)
      clearInterval(interval)
    },
  }
}
