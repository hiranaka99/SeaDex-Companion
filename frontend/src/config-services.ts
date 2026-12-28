import {
  SECRET_CONFIG_KEYS,
  type ConfigUpdate,
  type PublicArrInstance,
  type SecretConfigKey,
} from '../../shared/contracts.js'
import { ARR_TAG_KEYS } from '../../shared/settings.js'
import { ARR_NAMES } from '../../shared/arr-instances.js'
import type { DownloadProtocol } from '../../shared/download-contracts.js'
import type { Config } from './types.js'
import { sameData } from './utils.js'

export type Service = 'sonarr' | 'radarr' | 'qbittorrent' | 'sabnzbd' | 'animetosho' | 'amenzb' | 'prowlarr' | 'discord'
export type IntegrationService = Service | `arr:${string}`

export type ConfigDraft = Partial<Config>

export type DraftSetter = <K extends keyof Config>(name: K, value: Config[K]) => void

export function pickDraft<K extends keyof ConfigDraft>(draft: ConfigDraft, keys: readonly K[]): Pick<ConfigDraft, K> {
  const slice = {} as Pick<ConfigDraft, K>
  for (const key of keys) slice[key] = draft[key]
  return slice
}

interface ServiceDefinition {
  label: string
  fieldPrefix: string
  protocol?: DownloadProtocol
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
    configured: form => Boolean(form.animetosho_enabled) && filled(form, 'animetosho_url'),
  },
  amenzb: {
    label: 'AmeNZB',
    fieldPrefix: 'amenzb',
    protocol: 'usenet',
    configured: form => Boolean(form.amenzb_enabled) && filled(form, 'amenzb_url') && hasSecret(form, 'amenzb_key'),
  },
  prowlarr: {
    label: 'Prowlarr',
    fieldPrefix: 'prowlarr',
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

function withoutSavedFlags(form: ConfigDraft): ConfigDraft {
  const fields = { ...form }
  for (const key of SECRET_CONFIG_KEYS) delete fields[`${key}_configured`]
  delete fields.credentials_problem
  delete fields.lost_credentials
  return fields
}

/** Only what was changed on this page: the rest may have been saved elsewhere since the page was opened. */
export function changedSettings(saved: ConfigDraft, form: ConfigDraft): ConfigUpdate {
  // A tag name typed before the tags were switched off is no longer shown, so it is not saved.
  const shown = form.arr_tags_enabled ? form : { ...form, ...pickDraft(saved, ARR_TAG_KEYS) }
  const settings = withoutSavedFlags(shown)
  const changed = (Object.keys(settings) as (keyof Config)[]).filter(key => !sameData(saved[key], settings[key]))
  return { ...pickDraft(settings, changed), clear_secrets: clearedSecrets(saved, form) }
}

export const instanceService = (instance: Pick<PublicArrInstance, 'id'>): IntegrationService => `arr:${instance.id}`

export const instanceConfigured = (instance: PublicArrInstance): boolean =>
  Boolean(instance.url.trim() && (instance.key.trim() || instance.key_configured))

function instanceOfService(form: ConfigDraft, service: IntegrationService): PublicArrInstance | undefined {
  return service.startsWith('arr:')
    ? (form.arr_instances || []).find(instance => instanceService(instance) === service)
    : undefined
}

export function serviceLabel(form: ConfigDraft, service: IntegrationService): string {
  if (!service.startsWith('arr:')) return SERVICES[service as Service].label
  const instance = instanceOfService(form, service)
  return instance?.name.trim() || (instance ? ARR_NAMES[instance.kind] : 'Instance')
}
