import type { ArrInstanceConfig, Config, CredentialId, SecretConfigKey } from './contracts.js'

type LostCredentialSettings = Partial<Omit<Config, 'arr_instances'>> & {
  arr_instances?: readonly Pick<ArrInstanceConfig, 'id' | 'name'>[]
}

export interface MissingCredential {
  id: CredentialId
  label: string
  library: boolean
}

export const instanceCredential = (id: string): CredentialId => `arr:${id}`

const CREDENTIALS: Record<
  SecretConfigKey,
  { label: string; library?: boolean; used: (config: LostCredentialSettings) => unknown }
> = {
  sonarr_key: { label: 'Sonarr API key', library: true, used: config => config.sonarr_url },
  radarr_key: { label: 'Radarr API key', library: true, used: config => config.radarr_url },
  qbittorrent_pass: {
    label: 'qBittorrent password',
    used: config => config.qbittorrent_url && config.qbittorrent_user,
  },
  sabnzbd_key: { label: 'SABnzbd API key', used: config => config.sabnzbd_url },
  amenzb_key: { label: 'AmeNZB API key', used: config => config.amenzb_enabled && config.amenzb_url },
  prowlarr_key: { label: 'Prowlarr API key', used: config => config.prowlarr_enabled && config.prowlarr_url },
  webhook: { label: 'Discord webhook', used: config => config.notify_enabled },
}

/** The lost credentials of services still in use. The others stay marked, for when their service is used again. */
export function missingCredentials(config: LostCredentialSettings): MissingCredential[] {
  return (config.lost_credentials ?? []).flatMap((id): MissingCredential[] => {
    if (!id.startsWith('arr:')) {
      const { label, library = false, used } = CREDENTIALS[id as SecretConfigKey]
      return used(config) ? [{ id, label, library }] : []
    }
    const instance = config.arr_instances?.find(other => instanceCredential(other.id) === id)
    return instance ? [{ id, label: `${instance.name} API key`, library: true }] : []
  })
}

export const credentialMissing = (config: LostCredentialSettings, id: CredentialId): boolean =>
  missingCredentials(config).some(credential => credential.id === id)

export const credentialNames = (missing: readonly MissingCredential[]): string =>
  missing.map(({ label }) => label).join(', ')
