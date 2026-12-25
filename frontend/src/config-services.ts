import { SECRET_CONFIG_KEYS, type PublicArrInstance, type SecretConfigKey } from '../../shared/contracts.js'
import type { DownloadProtocol } from '../../shared/download-contracts.js'
import type { Config } from './types.js'

export type Service = 'sonarr' | 'radarr' | 'qbittorrent' | 'sabnzbd' | 'animetosho' | 'amenzb' | 'prowlarr' | 'discord'
export type IntegrationService = Service | `arr:${string}`

export type ConfigDraft = Partial<Config>

export type DraftSetter = <K extends keyof ConfigDraft>(name: K, value: ConfigDraft[K]) => void

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const defined = (value: object) => Object.entries(value).filter(([, item]) => item !== undefined)
  const leftEntries = defined(left)
  const rightValues = new Map(defined(right))
  return (
    leftEntries.length === rightValues.size &&
    leftEntries.every(([key, item]) => rightValues.has(key) && sameValue(item, rightValues.get(key)))
  )
}

export const sameDraft = (saved: ConfigDraft, draft: ConfigDraft): boolean => sameValue(saved, draft)

export function pickDraft<K extends keyof ConfigDraft>(draft: ConfigDraft, keys: readonly K[]): Pick<ConfigDraft, K> {
  const slice = {} as Pick<ConfigDraft, K>
  for (const key of keys) slice[key] = draft[key]
  return slice
}

interface ServiceDefinition {
  label: string
  fieldPrefix: string
  protocol?: DownloadProtocol
  enabledBy?: 'animetosho_enabled' | 'amenzb_enabled' | 'prowlarr_enabled'
  configured: (form: ConfigDraft) => boolean
}

const filled = (form: ConfigDraft, key: keyof ConfigDraft): boolean => Boolean(String(form[key] || '').trim())
// A password may consist of spaces, so it is not trimmed.
const secretTyped = (form: ConfigDraft, key: SecretConfigKey): boolean =>
  Boolean(key === 'qbittorrent_pass' ? form[key] : form[key]?.trim())
const hasSecret = (form: ConfigDraft, key: SecretConfigKey): boolean =>
  secretTyped(form, key) || Boolean(form[`${key}_configured`])

export const clearedSecrets = (saved: ConfigDraft, form: ConfigDraft): SecretConfigKey[] =>
  SECRET_CONFIG_KEYS.filter(
    key =>
      !hasSecret(form, key) &&
      (saved[`${key}_configured`] || (saved.lost_credentials?.includes(key) && !form.lost_credentials?.includes(key))),
  )

export const SERVICES: Record<Service, ServiceDefinition> = {
  sonarr: {
    label: 'Sonarr',
    fieldPrefix: 'sonarr',
    configured: form => filled(form, 'sonarr_url') && hasSecret(form, 'sonarr_key'),
  },
  radarr: {
    label: 'Radarr',
    fieldPrefix: 'radarr',
    configured: form => filled(form, 'radarr_url') && hasSecret(form, 'radarr_key'),
  },
  qbittorrent: {
    label: 'qBittorrent',
    fieldPrefix: 'qbittorrent',
    protocol: 'torrent',
    configured: form =>
      filled(form, 'qbittorrent_url') && filled(form, 'qbittorrent_user') && hasSecret(form, 'qbittorrent_pass'),
  },
  sabnzbd: {
    label: 'SABnzbd',
    fieldPrefix: 'sabnzbd',
    protocol: 'usenet',
    configured: form => filled(form, 'sabnzbd_url') && hasSecret(form, 'sabnzbd_key'),
  },
  animetosho: {
    label: 'AnimeTosho',
    fieldPrefix: 'animetosho',
    protocol: 'usenet',
    enabledBy: 'animetosho_enabled',
    configured: form => Boolean(form.animetosho_enabled) && filled(form, 'animetosho_url'),
  },
  amenzb: {
    label: 'AmeNZB',
    fieldPrefix: 'amenzb',
    protocol: 'usenet',
    enabledBy: 'amenzb_enabled',
    configured: form => Boolean(form.amenzb_enabled) && filled(form, 'amenzb_url') && hasSecret(form, 'amenzb_key'),
  },
  prowlarr: {
    label: 'Prowlarr',
    fieldPrefix: 'prowlarr',
    enabledBy: 'prowlarr_enabled',
    configured: form =>
      Boolean(form.prowlarr_enabled) && filled(form, 'prowlarr_url') && hasSecret(form, 'prowlarr_key'),
  },
  discord: { label: 'Discord', fieldPrefix: 'webhook', configured: form => hasSecret(form, 'webhook') },
}

export const SERVICE_IDS = Object.keys(SERVICES) as Service[]

const PROWLARR_USAGE_FIELDS = ['prowlarr_background_search', 'prowlarr_search_limit', 'prowlarr_fetch_limit']

export function serviceOfField(name: string): Service | undefined {
  if (name.endsWith('_scope') || PROWLARR_USAGE_FIELDS.includes(name)) return undefined
  return SERVICE_IDS.find(
    service => name === SERVICES[service].fieldPrefix || name.startsWith(`${SERVICES[service].fieldPrefix}_`),
  )
}

export function withoutSavedFlags(form: ConfigDraft): ConfigDraft {
  const fields = { ...form }
  for (const key of SECRET_CONFIG_KEYS) delete fields[`${key}_configured`]
  delete fields.credentials_problem
  delete fields.lost_credentials
  return fields
}

export const KIND_NAMES = { sonarr: 'Sonarr', radarr: 'Radarr' } as const

export const instanceService = (instance: Pick<PublicArrInstance, 'id'>): IntegrationService => `arr:${instance.id}`

export const instanceConfigured = (instance: PublicArrInstance): boolean =>
  Boolean(instance.url.trim() && (instance.key.trim() || instance.key_configured))

export function instanceOfService(form: ConfigDraft, service: IntegrationService): PublicArrInstance | undefined {
  return service.startsWith('arr:')
    ? (form.arr_instances || []).find(instance => instanceService(instance) === service)
    : undefined
}

export function serviceLabel(form: ConfigDraft, service: IntegrationService): string {
  if (!service.startsWith('arr:')) return SERVICES[service as Service].label
  const instance = instanceOfService(form, service)
  return instance?.name.trim() || (instance ? KIND_NAMES[instance.kind] : 'Instance')
}
