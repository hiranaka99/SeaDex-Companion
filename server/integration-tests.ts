import type { Config, JsonObject } from './types.js'
import type { ArrScopeOptions } from '../shared/contracts.js'
import { arrApiUrl, arrBaseUrl } from './arr-urls.js'
import { sabnzbdCategories } from './config.js'
import { sabSettings } from './client-identity.js'
import { USENET_PROVIDERS } from './usenet-providers.js'
import { api, apiFollowed } from './http.js'
import { postToDiscord } from './notifications.js'
import { errorMessage } from '../shared/errors.js'
import { ARR_NAMES, findArrInstance, type ArrInstance } from '../shared/arr-instances.js'
import { withArrApi } from './library.js'
import { qbTestConnection } from './qbittorrent.js'
import { sabMissingCategories, sabTestConnection } from './sabnzbd.js'
import { testProwlarr } from './prowlarr.js'
import { usenetParts } from './usenet-runtime.js'
import { settleAll } from './concurrency.js'

export function isArrService(service: string): boolean {
  return service === 'sonarr' || service === 'radarr' || service.startsWith('arr:')
}

function arrInstanceFor(config: Config, service: string): ArrInstance {
  const instance = findArrInstance(config, service.startsWith('arr:') ? service.slice(4) : service)
  if (!instance) throw new Error('Unknown Sonarr or Radarr instance')
  if (!arrApiUrl(instance.url) || !instance.key) throw new Error(`${instance.name} URL and API key are required`)
  return instance
}

export async function arrScopeOptions(config: Config, service: string): Promise<ArrScopeOptions> {
  const instance = arrInstanceFor(config, service)
  const followRedirects = instance.kind === 'sonarr'
  const [tags, folders] = await withArrApi(instance, base =>
    Promise.all([
      api(`${base}/tag`, instance.key, {}, followRedirects) as Promise<JsonObject[]>,
      api(`${base}/rootfolder`, instance.key, {}, followRedirects) as Promise<JsonObject[]>,
    ]),
  )
  const texts = (items: unknown, field: string) => [
    ...new Set((Array.isArray(items) ? items : []).map(item => String(item?.[field] || '').trim()).filter(Boolean)),
  ]
  return {
    tags: texts(tags, 'label')
      .map(label => label.toLowerCase())
      .sort((left, right) => left.localeCompare(right)),
    root_folders: texts(folders, 'path').sort((left, right) => left.localeCompare(right)),
  }
}

async function testArrInstance(instance: ArrInstance): Promise<string> {
  const { asked, answer } = await withArrApi(instance, async base => {
    const asked = `${base}/system/status`
    return { asked, answer: await apiFollowed(asked, instance.key) }
  })
  const status = answer.data as { appName?: unknown; instanceName?: unknown; version?: unknown } | null
  const other = instance.kind === 'sonarr' ? ARR_NAMES.radarr : ARR_NAMES.sonarr
  if (status?.appName === other)
    throw new Error(`This is ${other}'s address. Enter the Server URL and API key of ${ARR_NAMES[instance.kind]}.`)
  const name = String(status?.appName || status?.instanceName || ARR_NAMES[instance.kind])
  const connected = `Connected to ${name}${status?.version ? ` ${String(status.version)}` : ''}`
  if (answer.url === asked) return connected
  const address = redirectedBase(instance.url, asked, answer.url)
  if (address) throw new Error(`${connected}, but only through a redirect. Enter ${address} as its Server URL.`)
  if (instance.kind !== 'sonarr') throw new Error(`${connected}, but only through a redirect to ${answer.url}`)
  return connected
}

/** The base URL a redirect led to, or null when it is the one entered or cannot be told from the redirect. */
function redirectedBase(entered: string, asked: string, answered: string): string | null {
  const base = arrBaseUrl(entered)
  const route = asked.slice(base.length)
  const { origin, pathname } = new URL(answered)
  const reached = `${origin}${pathname}`.replace(/\/+$/, '')
  if (!reached.endsWith(route)) return null
  const address = reached.slice(0, -route.length)
  return address === arrBaseUrl(new URL(base).href) ? null : address
}

export async function testIntegration(config: Config, service: string): Promise<string> {
  if (isArrService(service)) return testArrInstance(arrInstanceFor(config, service))
  if (service === 'qbittorrent') {
    await qbTestConnection(config)
    return 'Connected to qBittorrent'
  }
  if (service === 'sabnzbd') {
    const settings = sabSettings(config)
    if (!settings) throw new Error('SABnzbd URL and full API key are required')
    // SABnzbd silently files NZBs with an unknown category under its default one, where Sonarr and Radarr never import
    // them.
    const [connection, categoryRead] = await settleAll([
      sabTestConnection(settings),
      sabMissingCategories(settings, sabnzbdCategories(config)),
    ])
    const { version } = connection()
    const missing = categoryRead()
    if (missing === null)
      throw new Error(
        `Connected to SABnzbd ${version}, but its category list could not be read to check the configured categories`,
      )
    if (missing.length)
      throw new Error(
        `Connected to SABnzbd ${version}, but it has no ${missing.length === 1 ? 'category' : 'categories'} named ${missing.map(name => `"${name}"`).join(' and ')}. Create ${missing.length === 1 ? 'it' : 'them'} in SABnzbd under Config → Categories, or enter the categories Sonarr and Radarr use.`,
      )
    return `Connected to SABnzbd ${version}`
  }
  if (service === 'animetosho') {
    if (!config.animetosho_url) throw new Error('AnimeTosho NEW API URL is required')
    await USENET_PROVIDERS.animetosho.test(USENET_PROVIDERS.animetosho.connection(config), usenetParts().fetch)
    return 'Connected to AnimeTosho NEW'
  }
  if (service === 'amenzb') {
    if (!config.amenzb_url || !config.amenzb_key) throw new Error('AmeNZB URL and API key are required')
    await USENET_PROVIDERS.amenzb.test(USENET_PROVIDERS.amenzb.connection(config), usenetParts().fetch)
    return 'AmeNZB accepted the API key'
  }
  if (service === 'prowlarr') {
    if (!config.prowlarr_url || !config.prowlarr_key) throw new Error('Prowlarr URL and API key are required')
    return await testProwlarr({ baseUrl: config.prowlarr_url, apiKey: config.prowlarr_key })
  }
  if (service === 'discord') {
    if (!config.webhook) throw new Error('Discord webhook URL is required')
    try {
      await postToDiscord(config.webhook, {
        embeds: [
          {
            title: 'Connection test successful',
            description: 'Your SeaDex Companion Discord webhook is configured correctly.',
            color: 0x57f287,
            footer: { text: 'SeaDex Companion' },
            timestamp: new Date().toISOString(),
          },
        ],
      })
    } catch (error) {
      throw new Error(`Discord rejected the test message (${errorMessage(error)})`, { cause: error })
    }
    return 'Test message sent to Discord'
  }
  throw new Error('Unknown integration')
}
