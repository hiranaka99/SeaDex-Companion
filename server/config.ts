import { isRecord } from '../shared/guards.js'
import { existsSync, readFileSync } from 'node:fs'
import { arrBaseUrl, forgetSonarrApiRoots } from './arr-urls.js'
import { DEFAULT_SCAN_SCHEDULE, normalizeScanSchedule } from './config-schedule.js'
import {
  CredentialFileReadError,
  decryptSecretValues,
  encryptSecretValues,
  loadEncryptedSecrets,
  loadSecretKey,
  type EncryptedSecretsPayload,
  type SecretValues,
} from './config-secrets.js'
import { currentGeneration } from './config-generation.js'
import { fileVersion } from './file-version.js'
import { CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from './paths.js'
import { readJson, writeJsonAtomic } from './persistence.js'
import { log } from './logging.js'
import { DEFAULT_DATETIME_FORMAT, isValidDateTimeFormat } from '../shared/datetime-format.js'
import { SECRET_CONFIG_KEYS, type CredentialId, type SecretConfigKey } from '../shared/contracts.js'
import { errorMessage } from '../shared/errors.js'
import {
  ARR_TAG_KEYS,
  ARR_TAG_PATTERN,
  DEFAULT_ARR_TAGS,
  DEFAULT_RELEASE_PREFERENCES,
  DEFAULT_TRACKER_MODE,
  DOWNLOAD_MODES,
  EMPTY_LIBRARY_SCOPE,
  normalizeLibraryScope,
  normalizeReleasePreferences,
  normalizeTrackerMode,
} from '../shared/settings.js'
import { credentialNames, instanceCredential, missingCredentials } from '../shared/lost-credentials.js'
import { configuredArrInstances, PRIMARY_INSTANCE_IDS } from '../shared/arr-instances.js'
import type { ArrInstanceConfig, Config, JsonObject, PublicConfig } from './types.js'

export const DEFAULT_CONFIG: Config = {
  sonarr_url: '',
  sonarr_key: '',
  radarr_url: '',
  radarr_key: '',
  sonarr_category: 'sonarr-anime',
  radarr_category: 'radarr-anime',
  sonarr_scope: EMPTY_LIBRARY_SCOPE,
  radarr_scope: EMPTY_LIBRARY_SCOPE,
  arr_instances: [],
  release_preferences: DEFAULT_RELEASE_PREFERENCES,
  tracker_mode: DEFAULT_TRACKER_MODE,
  verify_release_files: true,
  arr_tags_enabled: false,
  ...DEFAULT_ARR_TAGS,
  arr_unmonitor_best_owned: false,
  qbittorrent_url: '',
  qbittorrent_user: '',
  qbittorrent_pass: '',
  download_mode: 'torrent_only',
  sabnzbd_url: '',
  sabnzbd_key: '',
  sabnzbd_sonarr_category: 'sonarr-anime',
  sabnzbd_radarr_category: 'radarr-anime',
  animetosho_enabled: true,
  animetosho_url: 'https://feed.animetosho.net',
  amenzb_enabled: false,
  amenzb_url: 'https://amenzb.moe',
  amenzb_key: '',
  prowlarr_enabled: false,
  prowlarr_url: '',
  prowlarr_key: '',
  prowlarr_background_search: false,
  prowlarr_search_limit: 100,
  prowlarr_fetch_limit: 20,
  webhook: '',
  notify_enabled: true,
  notify_import_problems: true,
  datetime_format: DEFAULT_DATETIME_FORMAT,
  scan_schedule: DEFAULT_SCAN_SCHEDULE,
  send_usage_data: true,
  lost_credentials: [],
}

export const MAX_ARR_INSTANCES = 10
const INSTANCE_ID_PATTERN = /^[a-z0-9]{4,20}$/

export function serviceBaseUrl(value: unknown, label: string): string {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`${label} must be a valid URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`${label} must use HTTP or HTTPS`)
  return raw.replace(/\/+$/, '')
}

export function sabnzbdApiUrl(config: Config): string {
  const base = serviceBaseUrl(config.sabnzbd_url, 'sabnzbd_url')
  return base ? `${base.replace(/\/api$/i, '')}/api` : ''
}

interface CredentialsProblem {
  reason: string
  /** config.json is there but gave no settings, so the configuration holds the defaults. */
  settingsUnread: boolean
  readFailed: boolean
  /** As it is in config.json; undefined when the former separate secrets file holds the credentials. */
  payload: StoredConfig['_secrets']
}

interface LoadedConfig {
  version: string
  /** Shared by every read-only reader and never modified: a change replaces it. */
  config: Readonly<Config>
  problem: CredentialsProblem | null
}

let loadedConfig: LoadedConfig | null = null

const freezeShared = process.env.NODE_ENV === 'test' || import.meta.url.endsWith('.ts')

function freezeOutsideProduction(config: Config): Readonly<Config> {
  if (freezeShared) deepFreeze(config)
  return config
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
}

const configFilesVersion = (): string =>
  [CONFIG_FILE, SECRETS_KEY_FILE, ENCRYPTED_SECRETS_FILE].map(fileVersion).join('|')

export function configRevision(): string {
  return `${currentGeneration()}|${configFilesVersion()}|${credentialsProblem() ?? ''}`
}

function currentConfig(): LoadedConfig {
  // Taken before reading, so a file replaced during the read is read again next time.
  const version = configFilesVersion()
  if (loadedConfig?.version === version) return loadedConfig
  const before = loadedConfig?.problem
  const read = readConfig()
  const { problem } = read
  loadedConfig = { ...read, version, config: freezeOutsideProduction(read.config) }
  if (problem && problem.reason !== before?.reason)
    log(
      'ERROR',
      problem.settingsUnread
        ? `Saved settings cannot be read: ${problem.reason} Scans wait until then.`
        : `Saved credentials cannot be read: ${problem.reason} Put back the key file they were saved with, or enter them again under Configuration. Scans wait until then.`,
    )
  else if (before && !problem)
    log('INFO', `Saved ${before.settingsUnread ? 'settings' : 'credentials'} can be read again`)
  return loadedConfig
}

function savedConfig(): LoadedConfig {
  const loaded = currentConfig()
  if (loaded.problem?.settingsUnread) throw new Error(loaded.problem.reason)
  return loaded
}

export function readOnlyConfig(): Readonly<Config> {
  return currentConfig().config
}

/** Why the saved credentials cannot be read, or null. While there is a reason, the configuration lacks them all. */
export function credentialsProblem(): string | null {
  return currentConfig().problem?.reason ?? null
}

/** Why a Sonarr or Radarr library lacks its credentials, or null. Until then it must not be taken for disconnected. */
export function libraryCredentialsProblem(): string | null {
  const { config, problem } = currentConfig()
  if (problem) return `Your saved credentials cannot be read. ${problem.reason} See Configuration.`
  const missing = missingCredentials(config).filter(({ library }) => library)
  return missing.length
    ? `Enter the ${credentialNames(missing)} again under Configuration: the key that encrypted the saved credentials was lost.`
    : null
}

/**
 * Only the scheduler's tick asks for this: a retry on every read could change the answer of `credentialsProblem` between
 * a caller's configuration and its check, which would take the missing credentials for removed ones.
 */
export function retryFailedCredentialsRead(): void {
  if (loadedConfig?.problem?.readFailed) loadedConfig = { ...loadedConfig, version: '' }
}

/** Throws while config.json is there but cannot be read, so the defaults are never edited or shown as the settings. */
export function loadConfig(): Config {
  return structuredClone(savedConfig().config)
}

type StoredConfig = Partial<Config> & {
  autocheck_minutes?: unknown
  scan_webhook_secret?: string
  webhook_debounce_seconds?: number
  _secrets?: EncryptedSecretsPayload | null
}

function readStoredConfig(): StoredConfig {
  let text: string
  try {
    text = readFileSync(CONFIG_FILE, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new CredentialFileReadError(
      `The settings file ${CONFIG_FILE} cannot be read: ${errorMessage(error)}. Settings can only be saved once it can be.`,
      { cause: error },
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    // The parser's message quotes the file, which may hold a credential written by hand.
    throw new Error(
      `The settings file ${CONFIG_FILE} is damaged: it is not valid JSON. Settings can only be saved once it is repaired or moved away.`,
    )
  }
  return isRecord(raw) ? raw : {}
}

function readSecrets(stored: StoredConfig): SecretValues {
  if (!('_secrets' in stored)) return loadEncryptedSecrets()
  return stored._secrets ? decryptSecretValues(stored._secrets, loadSecretKey()) : {}
}

function readConfig(): Omit<LoadedConfig, 'version'> {
  let stored: StoredConfig | null = null
  let secrets: SecretValues = {}
  let problem: CredentialsProblem | null = null
  try {
    stored = readStoredConfig()
    secrets = readSecrets(stored)
  } catch (error) {
    problem = {
      reason: errorMessage(error),
      settingsUnread: stored === null,
      readFailed: error instanceof CredentialFileReadError,
      payload: stored?._secrets,
    }
  }
  return { config: configFrom(stored ?? {}, secrets, problem), problem }
}

const credentialValue = (config: Config, id: CredentialId): string | undefined =>
  id.startsWith('arr:')
    ? config.arr_instances.find(instance => instanceCredential(instance.id) === id)?.key
    : config[id as SecretConfigKey]

const credentialIds = (config: Config): CredentialId[] => [
  ...SECRET_CONFIG_KEYS,
  ...config.arr_instances.map(({ id }) => instanceCredential(id)),
]

/** What 3.6.3 and earlier saved does not say which credentials it holds, so that of every service set up may be there. */
function possiblyHeld(config: Config, ids: CredentialId[]): CredentialId[] {
  const switchedOn = { ...config, amenzb_enabled: true, prowlarr_enabled: true, notify_enabled: true }
  return missingCredentials({ ...switchedOn, lost_credentials: ids }).map(({ id }) => id)
}

function lostCredentials(stored: StoredConfig, config: Config, problem: CredentialsProblem | null): CredentialId[] {
  if (problem?.settingsUnread) return []
  const ids = credentialIds(config)
  const named = (list: unknown) => (Array.isArray(list) ? ids.filter(id => list.includes(id)) : [])
  const { holds, lost } = stored._secrets ?? {}
  const held = !problem ? [] : Array.isArray(holds) ? named(holds) : possiblyHeld(config, ids)
  const marked = new Set([...held, ...named(lost)])
  return ids.filter(id => marked.has(id) && !credentialValue(config, id))
}

function configFrom(
  stored: StoredConfig,
  encryptedSecrets: SecretValues,
  problem: CredentialsProblem | null = null,
): Config {
  const plaintextSecrets: Partial<Record<SecretConfigKey, string>> = {}
  for (const key of SECRET_CONFIG_KEYS) {
    if (typeof stored[key] === 'string' && stored[key]) plaintextSecrets[key] = stored[key]
  }
  const legacyMinutes = stored.autocheck_minutes
  const scanSchedule = normalizeScanSchedule(
    stored.scan_schedule,
    typeof legacyMinutes === 'number' && Number.isFinite(legacyMinutes) ? legacyMinutes : undefined,
  )
  const { arr_instance_keys: instanceKeys = {}, ...namedSecrets } = encryptedSecrets
  const config = {
    ...applyConfigUpdate({ ...DEFAULT_CONFIG, scan_schedule: scanSchedule }, stored),
    ...namedSecrets,
    ...plaintextSecrets,
  }
  config.arr_instances = config.arr_instances.map(instance => ({
    ...instance,
    key: instanceKeys[instance.id] || instance.key || '',
  }))
  config.sonarr_url = arrBaseUrl(config.sonarr_url)
  config.radarr_url = arrBaseUrl(config.radarr_url)
  config.lost_credentials = lostCredentials(stored, config, problem)
  return config
}

export function publicConfig(config: Config, credentialsProblem: string | null = null): PublicConfig {
  const redacted = Object.fromEntries(
    SECRET_CONFIG_KEYS.flatMap(key => [
      [key, ''],
      [`${key}_configured`, Boolean(config[key])],
    ]),
  )
  return {
    ...config,
    ...redacted,
    arr_instances: config.arr_instances.map(instance => ({
      ...instance,
      key: '',
      key_configured: Boolean(instance.key),
    })),
    credentials_problem: credentialsProblem,
  } as PublicConfig
}

function entersCredentials(before: Readonly<Config>, config: Omit<Config, 'lost_credentials'>): boolean {
  return (
    SECRET_CONFIG_KEYS.some(key => config[key] && config[key] !== before[key]) ||
    config.arr_instances.some(
      ({ id, key }) => key && key !== before.arr_instances.find(instance => instance.id === id)?.key,
    )
  )
}

function writeConfig(stored: JsonObject, secrets: SecretValues, problem: CredentialsProblem | null): void {
  loadedConfig = null
  writeJsonAtomic(CONFIG_FILE, stored, true, 0o600)
  loadedConfig = {
    version: configFilesVersion(),
    config: freezeOutsideProduction(configFrom(structuredClone(stored) as StoredConfig, secrets, problem)),
    problem,
  }
  forgetSonarrApiRoots()
}

export function saveConfig({ lost_credentials: lost, ...config }: Config): void {
  const { config: before, problem } = savedConfig()
  if (problem && !entersCredentials(before, config)) {
    // The encrypted credentials stay as they are, so their key can still open them.
    const { payload } = problem
    return writeConfig({ ...config, ...(payload === undefined ? {} : { _secrets: payload }) }, {}, problem)
  }
  // The saved credentials may be fine, so a new one must not replace them.
  if (problem?.readFailed) throw new Error(problem.reason)
  const stored: JsonObject = { ...config }
  const secrets: SecretValues = {}
  for (const key of SECRET_CONFIG_KEYS) {
    if (config[key]) secrets[key] = config[key]
    delete stored[key]
  }
  const instanceKeys = Object.fromEntries(
    config.arr_instances.filter(instance => instance.key).map(instance => [instance.id, instance.key]),
  )
  if (Object.keys(instanceKeys).length) secrets.arr_instance_keys = instanceKeys
  stored.arr_instances = config.arr_instances.map(({ key: _key, ...instance }) => instance)
  const holds = [
    ...SECRET_CONFIG_KEYS.filter(key => secrets[key]),
    ...Object.keys(instanceKeys).map(instanceCredential),
  ]
  stored._secrets =
    holds.length || lost.length
      ? { ...encryptSecretValues(secrets, loadSecretKey(true)), holds, ...(lost.length ? { lost } : {}) }
      : null
  writeConfig(stored, secrets, null)
  const missing = problem ? missingCredentials({ ...config, lost_credentials: lost }) : []
  if (problem)
    log(
      'WARNING',
      `New credentials replaced the saved ones, which could not be read${missing.length ? `. Still to be entered again: ${credentialNames(missing)}` : ''}`,
    )
}

export function migrateConfig(): void {
  if (!existsSync(CONFIG_FILE)) return
  const stored = readJson<JsonObject | null>(CONFIG_FILE, null)
  if (isRecord(stored) && !('_secrets' in stored) && !credentialsProblem()) {
    saveConfig(loadConfig())
    log('INFO', 'Migrated configuration to an atomic encrypted snapshot')
  }
}

export function sabnzbdCategories(config: Config): string[] {
  const configured = configuredArrInstances(config).map(instance => instance.sabnzbd_category)
  return [
    ...new Set(
      [config.sabnzbd_sonarr_category, config.sabnzbd_radarr_category, ...configured]
        .map(category => category.trim())
        .filter(Boolean),
    ),
  ]
}

function normalizeArrInstances(raw: unknown, previous: ArrInstanceConfig[]): ArrInstanceConfig[] {
  if (!Array.isArray(raw)) throw new Error('arr_instances must be a list')
  if (raw.length > MAX_ARR_INSTANCES) throw new Error(`At most ${MAX_ARR_INSTANCES} additional instances are supported`)
  const ids = new Set<string>()
  const names = new Set<string>(['sonarr', 'radarr'])
  return raw.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error('Each additional instance must be an object')
    const source = entry as Record<string, unknown>
    const id = String(source.id ?? '').trim()
    if (!INSTANCE_ID_PATTERN.test(id) || PRIMARY_INSTANCE_IDS.includes(id))
      throw new Error('Each additional instance needs an identifier of 4 to 20 lowercase letters or digits')
    if (ids.has(id)) throw new Error('Additional instance identifiers must be unique')
    ids.add(id)
    if (source.kind !== 'sonarr' && source.kind !== 'radarr')
      throw new Error('An additional instance must be either Sonarr or Radarr')
    const existing = previous.find(instance => instance.id === id)
    if (existing && existing.kind !== source.kind)
      throw new Error('An additional instance cannot change between Sonarr and Radarr')
    const name = String(source.name ?? '')
      .trim()
      .replace(/\s+/g, ' ')
    if (!name || name.length > 40) throw new Error('Each additional instance needs a name of 1 to 40 characters')
    if (names.has(name.toLowerCase())) throw new Error(`Instance names must be unique: "${name}" is already used`)
    names.add(name.toLowerCase())
    const key = String(source.key ?? '').trim()
    return {
      id,
      kind: source.kind,
      name,
      url: arrBaseUrl(source.url),
      key: key || existing?.key || '',
      category: String(source.category ?? existing?.category ?? `${source.kind}-anime`).trim(),
      sabnzbd_category: String(source.sabnzbd_category ?? existing?.sabnzbd_category ?? `${source.kind}-anime`).trim(),
      scope: normalizeLibraryScope(source.scope, `Scope of ${name}`),
    }
  })
}

export function applyConfigUpdate(config: Config, input: unknown): Config {
  if (!isRecord(input)) throw new Error('Configuration must be an object')
  const data = input
  const next = { ...config }
  const cleared = new Set(Array.isArray(data.clear_secrets) ? data.clear_secrets : [])
  for (const key of SECRET_CONFIG_KEYS) {
    if (cleared.has(key)) next[key] = ''
    else if (key in data) {
      const raw = data[key] == null ? '' : String(data[key])
      const value = key === 'qbittorrent_pass' ? raw : raw.trim()
      if (value) next[key] = value
    }
  }
  for (const key of [
    'sonarr_url',
    'radarr_url',
    'sonarr_category',
    'radarr_category',
    'qbittorrent_url',
    'qbittorrent_user',
    'sabnzbd_sonarr_category',
    'sabnzbd_radarr_category',
  ] as const) {
    if (key in data)
      next[key] = key === 'sonarr_url' || key === 'radarr_url' ? arrBaseUrl(data[key]) : String(data[key] ?? '').trim()
  }
  if ('download_mode' in data) {
    if (
      typeof data.download_mode !== 'string' ||
      !DOWNLOAD_MODES.includes(data.download_mode as (typeof DOWNLOAD_MODES)[number])
    )
      throw new Error('download_mode must be torrent_only, usenet_only, or choose')
    next.download_mode = data.download_mode as Config['download_mode']
  }
  if ('sabnzbd_url' in data) next.sabnzbd_url = serviceBaseUrl(data.sabnzbd_url, 'sabnzbd_url')
  if ('animetosho_url' in data) next.animetosho_url = serviceBaseUrl(data.animetosho_url, 'animetosho_url')
  if ('amenzb_url' in data) next.amenzb_url = serviceBaseUrl(data.amenzb_url, 'amenzb_url')
  if ('prowlarr_url' in data) next.prowlarr_url = serviceBaseUrl(data.prowlarr_url, 'prowlarr_url')
  for (const key of [
    'notify_enabled',
    'notify_import_problems',
    'animetosho_enabled',
    'amenzb_enabled',
    'prowlarr_enabled',
    'prowlarr_background_search',
    'verify_release_files',
    'arr_tags_enabled',
    'arr_unmonitor_best_owned',
    'send_usage_data',
  ] as const) {
    if (key in data) {
      if (typeof data[key] !== 'boolean') throw new Error(`${key} must be a boolean`)
      next[key] = data[key]
    }
  }
  for (const [key, max] of [
    ['prowlarr_search_limit', 10_000],
    ['prowlarr_fetch_limit', 1_000],
  ] as const) {
    if (!(key in data)) continue
    const limit = typeof data[key] === 'string' && data[key].trim() ? Number(data[key]) : data[key]
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > max)
      throw new Error(`${key} must be a whole number from 0 to ${max}`)
    next[key] = limit
  }
  if ('datetime_format' in data) {
    const raw = String(data.datetime_format ?? '').trim()
    if (!raw) next.datetime_format = DEFAULT_DATETIME_FORMAT
    else if (isValidDateTimeFormat(raw)) next.datetime_format = raw
    else
      throw new Error(
        'datetime_format must contain date/time tokens (YYYY MM DD HH mm ss) with only punctuation around them',
      )
  }
  if ('scan_schedule' in data) next.scan_schedule = normalizeScanSchedule(data.scan_schedule)
  if ('sonarr_scope' in data) next.sonarr_scope = normalizeLibraryScope(data.sonarr_scope, 'sonarr_scope')
  if ('radarr_scope' in data) next.radarr_scope = normalizeLibraryScope(data.radarr_scope, 'radarr_scope')
  if ('arr_instances' in data)
    next.arr_instances = normalizeArrInstances(data.arr_instances, config.arr_instances || [])
  if ('release_preferences' in data) next.release_preferences = normalizeReleasePreferences(data.release_preferences)
  if ('tracker_mode' in data) next.tracker_mode = normalizeTrackerMode(data.tracker_mode)
  next.lost_credentials = config.lost_credentials.filter(id => !cleared.has(id) && !credentialValue(next, id))
  for (const key of ARR_TAG_KEYS) {
    if (!(key in data)) continue
    const label = String(data[key] ?? '')
      .trim()
      .toLowerCase()
    if (label && !ARR_TAG_PATTERN.test(label))
      throw new Error(`${key} may contain only lowercase letters, digits, and hyphens`)
    next[key] = label
  }
  const labels = ARR_TAG_KEYS.map(key => next[key]).filter(Boolean)
  if (new Set(labels).size !== labels.length) throw new Error('Each status tag needs a different name')
  if (next.arr_tags_enabled && !labels.length) throw new Error('Enter at least one tag name to write status tags')
  return next
}

export function integrationConfig(config: Config, service: string, input: unknown): Config {
  const fields: Record<string, readonly string[]> = {
    sonarr: ['sonarr_url', 'sonarr_key', 'sonarr_scope'],
    radarr: ['radarr_url', 'radarr_key', 'radarr_scope'],
    qbittorrent: ['qbittorrent_url', 'qbittorrent_user', 'qbittorrent_pass'],
    discord: ['webhook'],
    sabnzbd: ['sabnzbd_url', 'sabnzbd_key', 'sabnzbd_sonarr_category', 'sabnzbd_radarr_category'],
    animetosho: ['animetosho_enabled', 'animetosho_url'],
    amenzb: ['amenzb_enabled', 'amenzb_url', 'amenzb_key'],
    prowlarr: ['prowlarr_enabled', 'prowlarr_url', 'prowlarr_key'],
  }
  const data = isRecord(input) ? input : {}
  if (service.startsWith('arr:'))
    return applyConfigUpdate(config, 'arr_instances' in data ? { arr_instances: data.arr_instances } : {})
  const allowed = fields[service]
  if (!allowed) throw new Error('Unknown integration')
  return applyConfigUpdate(config, {
    ...Object.fromEntries(allowed.filter(key => key in data).map(key => [key, data[key]])),
    clear_secrets: Array.isArray(data.clear_secrets)
      ? data.clear_secrets.filter(key => typeof key === 'string' && allowed.includes(key))
      : [],
  })
}
