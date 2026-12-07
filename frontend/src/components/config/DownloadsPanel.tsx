import { memo, useId } from 'react'
import { buttonBase, cx } from '../../styles'
import type { ProwlarrSearchStatus, SecretConfigKey } from '../../../../shared/contracts'
import { DEFAULT_TRACKER_MODE } from '../../../../shared/settings'
import Icon from '../Icons'
import type { ConfigDraft, DraftSetter, IntegrationService, Service } from '../../config-services'
import { connectionOf, type ConnectionStates } from '../../useConnectionTests'
import { displayDateTime } from '../../datetime'
import {
  expectedSearchesText,
  PROWLARR_FETCH_LIMIT,
  PROWLARR_SEARCH_LIMIT,
  sweepSummaryLines,
} from '../../usenet-review'
import { downloadModes, Field, IntegrationCard, LimitField, subheading, ToggleRow } from './parts'
import { SettingsPanel } from './SettingsTabs'

/** The settings the downloads panel shows; it is given these and no others, so typing elsewhere leaves it alone. */
export const DOWNLOADS_FIELDS = [
  'download_mode',
  'qbittorrent_url',
  'qbittorrent_user',
  'qbittorrent_pass',
  'qbittorrent_pass_configured',
  'sabnzbd_url',
  'sabnzbd_key',
  'sabnzbd_key_configured',
  'sabnzbd_sonarr_category',
  'sabnzbd_radarr_category',
  'animetosho_enabled',
  'animetosho_url',
  'amenzb_enabled',
  'amenzb_url',
  'amenzb_key',
  'amenzb_key_configured',
  'prowlarr_enabled',
  'prowlarr_url',
  'prowlarr_key',
  'prowlarr_key_configured',
  'prowlarr_background_search',
  'prowlarr_search_limit',
  'prowlarr_fetch_limit',
  'tracker_mode',
] as const satisfies readonly (keyof ConfigDraft)[]

interface Props {
  base: string
  active: boolean
  draft: Pick<ConfigDraft, (typeof DOWNLOADS_FIELDS)[number]>
  configured: Record<Service, boolean>
  connections: ConnectionStates
  searchStatus: ProwlarrSearchStatus | null
  /** Reads the search status again, as when a search ran outside the app. */
  onRefreshSearchStatus: () => void
  set: DraftSetter
  onClearSecret: (name: SecretConfigKey) => void
  onTest: (service: IntegrationService) => Promise<boolean>
}

/** The download method, the download clients, and the indexers that find what they download. */
function DownloadsPanel({
  base,
  active,
  draft,
  configured,
  connections,
  searchStatus,
  onRefreshSearchStatus,
  set,
  onClearSecret,
  onTest,
}: Props) {
  const methodId = useId()
  const downloadMode = draft.download_mode ?? 'torrent_only'
  const torrentShown = downloadMode !== 'usenet_only'
  const usenetShown = downloadMode !== 'torrent_only'
  const usenetIndexerReady = configured.animetosho || configured.amenzb
  return (
    <SettingsPanel base={base} tab="downloads" active={active}>
      <div>
        <h3 id={methodId} className={subheading}>
          Download method
        </h3>
        <p className="mt-1 mb-3 text-xs text-muted">Only the services this method uses are shown below.</p>
        <div role="radiogroup" aria-labelledby={methodId} className="grid gap-2 md:grid-cols-3">
          {downloadModes.map(([mode, label]) => (
            <label
              key={mode}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-line bg-canvas-soft p-4 text-sm has-[:checked]:border-accent has-[:checked]:bg-accent/10"
            >
              <input
                type="radio"
                name="download_mode"
                className="size-4 shrink-0 accent-accent"
                checked={downloadMode === mode}
                onChange={() => set('download_mode', mode)}
              />
              <span className="font-semibold text-ink">{label}</span>
            </label>
          ))}
        </div>
        {downloadMode === 'usenet_only' && (!configured.sabnzbd || !usenetIndexerReady) && (
          <p
            role="status"
            className="mt-3 mb-0 flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/8 p-3 text-xs text-warn"
          >
            <Icon name="alert" size={14} className="mt-0.5 shrink-0" />
            <span>
              Usenet-only mode needs{' '}
              {!configured.sabnzbd && !usenetIndexerReady
                ? 'a working SABnzbd connection and an enabled indexer (AnimeTosho or AmeNZB)'
                : !configured.sabnzbd
                  ? 'a working SABnzbd connection'
                  : 'an enabled indexer (AnimeTosho or AmeNZB) to find NZBs'}
              .
            </span>
          </p>
        )}
      </div>
      <div className="grid grid-cols-2 gap-4 max-[1100px]:grid-cols-1">
        {torrentShown && (
          <IntegrationCard
            brand="qbittorrent"
            title="qBittorrent"
            description="Sends public torrent releases directly to your client"
            configured={configured.qbittorrent}
            connection={connectionOf(connections, 'qbittorrent')}
            onTest={() => void onTest('qbittorrent')}
          >
            <Field
              name="qbittorrent_url"
              type="url"
              label="Web API URL"
              placeholder="http://192.168.1.10:8080"
              form={draft}
              set={set}
            />
            <Field
              name="qbittorrent_user"
              type="text"
              label="Username"
              placeholder="qBittorrent username"
              form={draft}
              set={set}
            />
            <Field
              name="qbittorrent_pass"
              type="password"
              label="Password"
              placeholder="qBittorrent password"
              configured={!!draft.qbittorrent_pass_configured}
              onClear={() => onClearSecret('qbittorrent_pass')}
              form={draft}
              set={set}
            />
          </IntegrationCard>
        )}
        {usenetShown && (
          <IntegrationCard
            brand="sabnzbd"
            title="SABnzbd"
            description="Usenet downloader, required for Usenet downloads"
            configured={configured.sabnzbd}
            connection={connectionOf(connections, 'sabnzbd')}
            onTest={() => void onTest('sabnzbd')}
          >
            <Field
              name="sabnzbd_url"
              type="url"
              label="Server URL"
              placeholder="http://192.168.1.10:8080"
              form={draft}
              set={set}
            />
            <Field
              name="sabnzbd_key"
              type="password"
              label="API key"
              placeholder="Enter the SABnzbd API key"
              configured={!!draft.sabnzbd_key_configured}
              onClear={() => onClearSecret('sabnzbd_key')}
              form={draft}
              set={set}
            />
            <Field
              name="sabnzbd_sonarr_category"
              type="text"
              label="Sonarr category"
              hint="Must match the category configured in Sonarr"
              placeholder="sonarr-anime"
              form={draft}
              set={set}
            />
            <Field
              name="sabnzbd_radarr_category"
              type="text"
              label="Radarr category"
              hint="Must match the category configured in Radarr"
              placeholder="radarr-anime"
              form={draft}
              set={set}
            />
          </IntegrationCard>
        )}
      </div>
      {usenetShown && (
        <div>
          <h3 className={subheading}>Usenet indexers</h3>
          <p className="mt-1 mb-3 text-xs text-muted">
            Indexers find the NZBs that SABnzbd downloads. Enable at least one.
          </p>
          <div className="grid grid-cols-2 gap-4 max-[1100px]:grid-cols-1">
            <IntegrationCard
              brand="animetosho"
              title="AnimeTosho"
              description="Usenet anime index; no API key needed"
              configured={configured.animetosho}
              disabled={!draft.animetosho_enabled}
              connection={connectionOf(connections, 'animetosho')}
              onTest={() => void onTest('animetosho')}
            >
              <ToggleRow
                label="Search AnimeTosho for NZBs"
                checked={!!draft.animetosho_enabled}
                onChange={checked => set('animetosho_enabled', checked)}
              />
              <details className="text-xs">
                <summary className="touch-target flex cursor-pointer items-center font-semibold text-muted hover:text-ink">
                  Advanced: feed URL
                </summary>
                <div className="pt-2">
                  <Field
                    name="animetosho_url"
                    type="url"
                    label="Feed URL"
                    hint="Used for NZB discovery; no key required"
                    placeholder="https://feed.animetosho.net"
                    form={draft}
                    set={set}
                  />
                </div>
              </details>
            </IntegrationCard>
            <IntegrationCard
              brand="amenzb"
              title="AmeNZB"
              description="Hash-linked Usenet index; requires your account API key"
              configured={configured.amenzb}
              disabled={!draft.amenzb_enabled}
              connection={connectionOf(connections, 'amenzb')}
              onTest={() => void onTest('amenzb')}
            >
              <ToggleRow
                label="Search AmeNZB for NZBs"
                checked={!!draft.amenzb_enabled}
                onChange={checked => set('amenzb_enabled', checked)}
              />
              <Field
                name="amenzb_url"
                type="url"
                label="Server URL"
                placeholder="https://amenzb.moe"
                form={draft}
                set={set}
              />
              <Field
                name="amenzb_key"
                type="password"
                label="API key"
                hint="Required; find your key on amenzb.moe"
                placeholder="Enter the AmeNZB API key"
                configured={!!draft.amenzb_key_configured}
                onClear={() => onClearSecret('amenzb_key')}
                form={draft}
                set={set}
              />
            </IntegrationCard>
          </div>
        </div>
      )}
      <div>
        <h3 className={subheading}>Private-tracker releases</h3>
        <p className="mt-1 mb-3 max-w-[72ch] text-xs text-muted">
          Prowlarr finds releases SeaDex lists on private trackers, through the indexers you set up in Prowlarr. A
          torrent is only sent when its files match the ones SeaDex lists, byte for byte. An NZB is sent when it names
          every file with a matching size; a match without exact sizes in the post is labelled near-exact.
        </p>
        <div className="grid grid-cols-2 gap-4 max-[1100px]:grid-cols-1">
          <IntegrationCard
            brand="prowlarr"
            title="Prowlarr"
            description="Searches your private trackers and Usenet indexers; requires the Prowlarr API key"
            configured={configured.prowlarr}
            disabled={!draft.prowlarr_enabled}
            connection={connectionOf(connections, 'prowlarr')}
            onTest={() => void onTest('prowlarr')}
          >
            <ToggleRow
              label="Find private-tracker releases through Prowlarr"
              checked={!!draft.prowlarr_enabled}
              onChange={checked => set('prowlarr_enabled', checked)}
            />
            <Field
              name="prowlarr_url"
              type="url"
              label="Server URL"
              hint="Include any URL base, such as /prowlarr"
              placeholder="http://192.168.1.10:9696"
              form={draft}
              set={set}
            />
            <Field
              name="prowlarr_key"
              type="password"
              label="API key"
              hint="Prowlarr → Settings → General → API Key"
              placeholder="Enter the Prowlarr API key"
              configured={!!draft.prowlarr_key_configured}
              onClear={() => onClearSecret('prowlarr_key')}
              form={draft}
              set={set}
            />
            {draft.prowlarr_enabled && (draft.tracker_mode || DEFAULT_TRACKER_MODE) === 'public' && (
              <p className="m-0 flex items-start gap-1.5 text-xs text-warn" role="note">
                <Icon name="info" size={14} className="mt-0.5 shrink-0" />
                <span>
                  Release preferences use public trackers only, so Prowlarr is not used until you include private
                  trackers there.
                </span>
              </p>
            )}
            {usenetShown && (
              <div className="flex flex-col gap-4 border-t border-line pt-4">
                <ToggleRow
                  label="Search Usenet indexers in the background"
                  hint={`After each scan, Prowlarr's Usenet indexers are searched for private-tracker releases and for releases AnimeTosho and AmeNZB do not have, so results are ready when you download. No NZB is fetched.${
                    searchStatus ? ` ${expectedSearchesText(searchStatus)}` : ''
                  }`}
                  checked={!!draft.prowlarr_background_search}
                  onChange={checked => set('prowlarr_background_search', checked)}
                />
                <div className="grid grid-cols-2 items-start gap-4 max-[600px]:grid-cols-1">
                  <LimitField
                    name="prowlarr_search_limit"
                    label="Daily searches per indexer"
                    hint="Background searches only, up to 10,000. 0 means no limit from SeaDex Companion; Prowlarr's own limits still apply."
                    max={PROWLARR_SEARCH_LIMIT.max}
                    value={draft.prowlarr_search_limit ?? PROWLARR_SEARCH_LIMIT.fallback}
                    onChange={value => set('prowlarr_search_limit', value)}
                  />
                  <LimitField
                    name="prowlarr_fetch_limit"
                    label="Daily NZB checks per indexer"
                    hint="Up to 1,000. Each check fetches one NZB, which the indexer counts as a download. 0 means no limit from SeaDex Companion."
                    max={PROWLARR_FETCH_LIMIT.max}
                    value={draft.prowlarr_fetch_limit ?? PROWLARR_FETCH_LIMIT.fallback}
                    onChange={value => set('prowlarr_fetch_limit', value)}
                  />
                </div>
                {searchStatus?.summary && (
                  <div className="text-xs text-muted">
                    <p className="m-0 font-semibold text-ink">
                      Latest background search, finished{' '}
                      <time dateTime={searchStatus.summary.finished_at}>
                        {displayDateTime(searchStatus.summary.finished_at)}
                      </time>
                    </p>
                    <ul className="mt-1 mb-0 list-none space-y-0.5 p-0 tabular-nums wrap-anywhere">
                      {sweepSummaryLines(searchStatus.summary).map(line => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <div>
                  <button
                    type="button"
                    className={cx(buttonBase, 'border-line bg-panel text-ink')}
                    onClick={onRefreshSearchStatus}
                  >
                    <Icon name="refresh" size={15} />
                    Refresh search status
                  </button>
                </div>
              </div>
            )}
          </IntegrationCard>
        </div>
      </div>
    </SettingsPanel>
  )
}

/** Hidden, it stays mounted for the browser's form validation, and skips rendering while its props are unchanged. */
export default memo(DownloadsPanel)
