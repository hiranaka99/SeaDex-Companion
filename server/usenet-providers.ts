import type { Config } from './types.js'
import { HASH_INDEXER_CONFIG_KEYS, type UsenetProvider } from '../shared/usenet-contracts.js'
import { sendReadiness } from '../shared/send-routes.js'
import { ANIMETOSHO_ENTRY_PATTERN, fetchAnimeToshoNzb, lookupAnimeTosho, testAnimeTosho } from './animetosho.js'
import { AMENZB_ENTRY_PATTERN, fetchAmeNZBNzb, lookupAmeNZB, testAmeNZB } from './amenzb.js'
import type { ProviderLookup, ProviderSettings, UsenetMatch } from './usenet-provider-types.js'

export interface UsenetProviderDefinition {
  label: string
  configKeys: readonly (keyof Config)[]
  entryPattern: RegExp
  connection(config: Config): ProviderSettings
  usable(config: Config): boolean
  lookup(settings: ProviderSettings, hash: string, fetchImpl: typeof fetch): Promise<ProviderLookup>
  fetchNzb(settings: ProviderSettings, match: UsenetMatch, fetchImpl: typeof fetch): Promise<Uint8Array>
  test(settings: ProviderSettings, fetchImpl: typeof fetch): Promise<void>
}

export const USENET_PROVIDERS: Record<UsenetProvider, UsenetProviderDefinition> = {
  animetosho: {
    label: 'AnimeTosho',
    configKeys: HASH_INDEXER_CONFIG_KEYS.animetosho,
    entryPattern: ANIMETOSHO_ENTRY_PATTERN,
    connection: config => ({ baseUrl: config.animetosho_url }),
    usable: config => sendReadiness(config).hashIndexers.animetosho,
    lookup: (settings, hash, fetchImpl) => lookupAnimeTosho(settings, hash, fetchImpl),
    fetchNzb: (settings, match, fetchImpl) => fetchAnimeToshoNzb(settings, match, fetchImpl),
    test: (settings, fetchImpl) => testAnimeTosho(settings, fetchImpl),
  },
  amenzb: {
    label: 'AmeNZB',
    configKeys: HASH_INDEXER_CONFIG_KEYS.amenzb,
    entryPattern: AMENZB_ENTRY_PATTERN,
    connection: config => ({ baseUrl: config.amenzb_url, apiKey: config.amenzb_key }),
    usable: config => sendReadiness(config).hashIndexers.amenzb,
    lookup: (settings, hash, fetchImpl) => lookupAmeNZB(settings, hash, fetchImpl),
    fetchNzb: (settings, match, fetchImpl) => fetchAmeNZBNzb(settings, match, fetchImpl),
    test: (settings, fetchImpl) => testAmeNZB(settings, fetchImpl),
  },
}

export const USENET_PROVIDER_IDS = Object.keys(USENET_PROVIDERS) as UsenetProvider[]

export const isUsenetProvider = (value: unknown): value is UsenetProvider =>
  typeof value === 'string' && Object.hasOwn(USENET_PROVIDERS, value)

export function providerSettings(config: Config, provider: UsenetProvider): ProviderSettings | null {
  const definition = USENET_PROVIDERS[provider]
  return definition.usable(config) ? definition.connection(config) : null
}
