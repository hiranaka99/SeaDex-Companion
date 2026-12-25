import type { ArrInstanceConfig, ArrKind, Config, LibraryScope } from './contracts.js'
import type { DownloadProtocol } from './download-contracts.js'
import { EMPTY_LIBRARY_SCOPE } from './settings.js'

export interface ArrInstance {
  id: string
  kind: ArrKind
  arr: 'Sonarr' | 'Radarr'
  name: string
  primary: boolean
  url: string
  key: string
  configured: boolean
  category: string
  sabnzbd_category: string
  scope: LibraryScope
}

export const ARR_NAMES: Record<ArrKind, 'Sonarr' | 'Radarr'> = { sonarr: 'Sonarr', radarr: 'Radarr' }
export const PRIMARY_INSTANCE_IDS: readonly string[] = ['sonarr', 'radarr']
type AdditionalInstanceSettings = ArrInstanceConfig & { key_configured?: boolean }

export type InstanceSettings = Partial<
  Pick<
    Config,
    | 'sonarr_url'
    | 'sonarr_key'
    | 'sonarr_category'
    | 'sabnzbd_sonarr_category'
    | 'sonarr_scope'
    | 'radarr_url'
    | 'radarr_key'
    | 'radarr_category'
    | 'sabnzbd_radarr_category'
    | 'radarr_scope'
  >
> & {
  sonarr_key_configured?: boolean
  radarr_key_configured?: boolean
  arr_instances?: AdditionalInstanceSettings[]
}

const isConfigured = (url: string, key: string, keyConfigured: boolean | undefined): boolean =>
  Boolean(url && (key || keyConfigured))

function additionalInstance(instance: AdditionalInstanceSettings): ArrInstance {
  return {
    id: instance.id,
    kind: instance.kind,
    arr: ARR_NAMES[instance.kind],
    name: instance.name,
    primary: false,
    url: instance.url,
    key: instance.key,
    configured: isConfigured(instance.url, instance.key, instance.key_configured),
    category: instance.category,
    sabnzbd_category: instance.sabnzbd_category,
    scope: instance.scope || EMPTY_LIBRARY_SCOPE,
  }
}

export function arrInstances(config: InstanceSettings): ArrInstance[] {
  return [
    {
      id: 'sonarr',
      kind: 'sonarr',
      arr: 'Sonarr',
      name: 'Sonarr',
      primary: true,
      url: config.sonarr_url || '',
      key: config.sonarr_key || '',
      configured: isConfigured(config.sonarr_url || '', config.sonarr_key || '', config.sonarr_key_configured),
      category: config.sonarr_category || '',
      sabnzbd_category: config.sabnzbd_sonarr_category || '',
      scope: config.sonarr_scope || EMPTY_LIBRARY_SCOPE,
    },
    {
      id: 'radarr',
      kind: 'radarr',
      arr: 'Radarr',
      name: 'Radarr',
      primary: true,
      url: config.radarr_url || '',
      key: config.radarr_key || '',
      configured: isConfigured(config.radarr_url || '', config.radarr_key || '', config.radarr_key_configured),
      category: config.radarr_category || '',
      sabnzbd_category: config.sabnzbd_radarr_category || '',
      scope: config.radarr_scope || EMPTY_LIBRARY_SCOPE,
    },
    ...(config.arr_instances || []).map(additionalInstance),
  ]
}

export function configuredArrInstances(config: InstanceSettings): ArrInstance[] {
  return arrInstances(config).filter(instance => instance.configured)
}

export function libraryConnected(config: InstanceSettings | null | undefined): boolean {
  return !!config && configuredArrInstances(config).length > 0
}

export function findArrInstance(config: InstanceSettings, id: string): ArrInstance | undefined {
  return arrInstances(config).find(instance => instance.id === id)
}

export function instanceSourceKey(instance: Pick<ArrInstance, 'arr' | 'id' | 'primary'>): string {
  return instance.primary ? instance.arr : `${instance.arr}@${instance.id}`
}

interface SourceRef {
  arr?: unknown
  instance?: unknown
  instance_name?: unknown
}

export function sourceKeyOf(ref: SourceRef): string {
  const arr = String(ref.arr || 'Unknown')
  return typeof ref.instance === 'string' && ref.instance ? `${arr}@${ref.instance}` : arr
}

export function sourceNameOf(ref: SourceRef): string {
  return typeof ref.instance_name === 'string' && ref.instance_name ? ref.instance_name : String(ref.arr || 'Unknown')
}

export function instanceIdOf(ref: SourceRef): string {
  return typeof ref.instance === 'string' && ref.instance
    ? ref.instance
    : ref.arr === 'Sonarr'
      ? 'sonarr'
      : ref.arr === 'Radarr'
        ? 'radarr'
        : ''
}

export function instanceOf(config: InstanceSettings, ref: SourceRef): ArrInstance | undefined {
  const id = instanceIdOf(ref)
  return id ? findArrInstance(config, id) : undefined
}

export function instanceFinder(config: InstanceSettings): (ref: SourceRef) => ArrInstance | undefined {
  const byId = new Map<string, ArrInstance>()
  for (const instance of arrInstances(config)) if (!byId.has(instance.id)) byId.set(instance.id, instance)
  return ref => byId.get(instanceIdOf(ref))
}

export function instanceCategory(
  instance: Pick<ArrInstance, 'category' | 'sabnzbd_category'>,
  protocol: DownloadProtocol,
): string {
  return (protocol === 'usenet' ? instance.sabnzbd_category : instance.category).trim()
}

export function downloadCategory(
  config: InstanceSettings,
  source: string | SourceRef,
  protocol: DownloadProtocol,
): string {
  return instanceCategoryOf(instanceOf(config, typeof source === 'string' ? { arr: source } : source), protocol)
}

export const instanceCategoryOf = (
  instance: Pick<ArrInstance, 'category' | 'sabnzbd_category'> | undefined,
  protocol: DownloadProtocol,
): string => (instance ? instanceCategory(instance, protocol) : '')

export function instanceFields(instance: Pick<ArrInstance, 'id' | 'name' | 'primary'>): {
  instance?: string
  instance_name?: string
} {
  return instance.primary ? {} : { instance: instance.id, instance_name: instance.name }
}

/** The library instance a library key or a result key starts with. */
export function keyInstance(key: string): { instanceId: string; arr: 'Sonarr' | 'Radarr' } | null {
  const match = /^(Sonarr|Radarr)(?:@([a-z0-9]+))?:/.exec(key)
  if (!match) return null
  const arr = match[1] as 'Sonarr' | 'Radarr'
  return { instanceId: match[2] || arr.toLowerCase(), arr }
}

export function parseLibraryKey(
  libraryKey: string,
): { instanceId: string; arr: 'Sonarr' | 'Radarr'; itemId: number } | null {
  const instance = keyInstance(libraryKey)
  const item = /^[^:]+:item(\d+)$/.exec(libraryKey)
  return instance && item ? { ...instance, itemId: Number(item[1]) } : null
}
