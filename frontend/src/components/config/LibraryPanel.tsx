import { memo } from 'react'
import { ARR_NAMES } from '../../../../shared/arr-instances'
import type { ArrKind, ArrScopeOptions, PublicArrInstance, SecretConfigKey } from '../../../../shared/contracts'
import { instanceCredential } from '../../../../shared/lost-credentials'
import { EMPTY_LIBRARY_SCOPE } from '../../../../shared/settings'
import Icon from '../Icons'
import LibraryScopeEditor from '../LibraryScopeEditor'
import { buttonBase, cx } from '../../styles'
import {
  instanceConfigured,
  instanceService,
  type ConfigDraft,
  type DraftSetter,
  type IntegrationService,
} from '../../config-services'
import { connectionOf, type ConnectionStates } from '../../useConnectionTests'
import { Field, InputField, IntegrationCard } from './parts'
import { SettingsPanel } from './SettingsTabs'

export const LIBRARY_FIELDS = [
  'sonarr_url',
  'sonarr_key',
  'sonarr_key_configured',
  'sonarr_category',
  'sonarr_scope',
  'radarr_url',
  'radarr_key',
  'radarr_key_configured',
  'radarr_category',
  'radarr_scope',
  'arr_instances',
  'credentials_problem',
  'lost_credentials',
] as const satisfies readonly (keyof ConfigDraft)[]

interface Props {
  base: string
  active: boolean
  draft: Pick<ConfigDraft, (typeof LIBRARY_FIELDS)[number]>
  configured: { sonarr: boolean; radarr: boolean }
  connections: ConnectionStates
  guidedSetup: boolean
  librarySource: 'sonarr' | 'radarr'
  torrentShown: boolean
  usenetShown: boolean
  onLibrarySource: (source: 'sonarr' | 'radarr') => void
  set: DraftSetter
  onClearSecret: (name: SecretConfigKey) => void
  onTest: (service: IntegrationService) => Promise<boolean>
  loadScopeOptions: (service: IntegrationService) => Promise<ArrScopeOptions>
  updateInstance: (id: string, changes: Partial<PublicArrInstance>) => void
  addInstance: (kind: ArrKind) => void
  removeInstance: (instance: PublicArrInstance) => void
}

function LibraryPanel({
  base,
  active,
  draft,
  configured,
  connections,
  guidedSetup,
  librarySource,
  torrentShown,
  usenetShown,
  onLibrarySource,
  set,
  onClearSecret,
  onTest,
  loadScopeOptions,
  updateInstance,
  addInstance,
  removeInstance,
}: Props) {
  const instances = draft.arr_instances || []
  const showSonarr = !guidedSetup || librarySource === 'sonarr'
  const showRadarr = !guidedSetup || librarySource === 'radarr'
  return (
    <SettingsPanel base={base} tab="library" active={active}>
      <div>
        {guidedSetup && (
          <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Choose library source">
            {(['sonarr', 'radarr'] as const).map(service => (
              <button
                key={service}
                type="button"
                aria-pressed={librarySource === service}
                className={cx(
                  buttonBase,
                  librarySource === service ? 'border-accent bg-accent/12 text-ink' : 'border-line bg-panel text-muted',
                )}
                onClick={() => onLibrarySource(service)}
              >
                {service === 'sonarr' ? 'Sonarr · series' : 'Radarr · movies'}
              </button>
            ))}
          </div>
        )}
        <div className={cx('grid gap-4', !guidedSetup && 'grid-cols-2 max-[1100px]:grid-cols-1')}>
          {showSonarr && (
            <IntegrationCard
              brand="sonarr"
              title="Sonarr"
              description="Series library and season metadata"
              configured={configured.sonarr}
              connection={connectionOf(connections, 'sonarr')}
              onTest={() => void onTest('sonarr')}
            >
              <Field
                name="sonarr_url"
                type="url"
                label="Server URL"
                hint="The /api/v3 path is added automatically"
                placeholder="https://sonarr.example.com"
                required={configured.sonarr}
                form={draft}
                set={set}
              />
              <Field
                name="sonarr_key"
                type="password"
                label="API key"
                placeholder="Enter the Sonarr API key"
                required={configured.sonarr && !draft.sonarr_key_configured}
                configured={!!draft.sonarr_key_configured}
                onClear={() => onClearSecret('sonarr_key')}
                form={draft}
                set={set}
              />
              <Field
                name="sonarr_category"
                type="text"
                label="qBittorrent category"
                hint="Must match the category configured in Sonarr"
                placeholder="sonarr-anime"
                form={draft}
                set={set}
              />
              <LibraryScopeEditor
                kind="sonarr"
                appName="Sonarr"
                scope={draft.sonarr_scope || EMPTY_LIBRARY_SCOPE}
                onChange={scope => set('sonarr_scope', scope)}
                canLoad={configured.sonarr}
                loadOptions={() => loadScopeOptions('sonarr')}
              />
            </IntegrationCard>
          )}
          {showRadarr && (
            <IntegrationCard
              brand="radarr"
              title="Radarr"
              description="Movie library and release metadata"
              configured={configured.radarr}
              connection={connectionOf(connections, 'radarr')}
              onTest={() => void onTest('radarr')}
            >
              <Field
                name="radarr_url"
                type="url"
                label="Server URL"
                hint="The /api/v3 path is added automatically"
                placeholder="https://radarr.example.com"
                required={configured.radarr}
                form={draft}
                set={set}
              />
              <Field
                name="radarr_key"
                type="password"
                label="API key"
                placeholder="Enter the Radarr API key"
                required={configured.radarr && !draft.radarr_key_configured}
                configured={!!draft.radarr_key_configured}
                onClear={() => onClearSecret('radarr_key')}
                form={draft}
                set={set}
              />
              <Field
                name="radarr_category"
                type="text"
                label="qBittorrent category"
                hint="Must match the category configured in Radarr"
                placeholder="radarr-anime"
                form={draft}
                set={set}
              />
              <LibraryScopeEditor
                kind="radarr"
                appName="Radarr"
                scope={draft.radarr_scope || EMPTY_LIBRARY_SCOPE}
                onChange={scope => set('radarr_scope', scope)}
                canLoad={configured.radarr}
                loadOptions={() => loadScopeOptions('radarr')}
              />
            </IntegrationCard>
          )}
        </div>
        {!guidedSetup && instances.length > 0 && (
          <div className="mt-4 grid grid-cols-2 gap-4 max-[1100px]:grid-cols-1">
            {instances.map(instance => {
              const app = ARR_NAMES[instance.kind]
              const name = instance.name.trim() || `New ${app} instance`
              return (
                <div key={instance.id} id={`instance-${instance.id}`} className="contents">
                  <IntegrationCard
                    brand={instance.kind}
                    title={name}
                    description={
                      instance.kind === 'sonarr'
                        ? 'Additional Sonarr series library'
                        : 'Additional Radarr movie library'
                    }
                    configured={instanceConfigured(instance)}
                    connection={connectionOf(connections, instanceService(instance))}
                    onTest={() => void onTest(instanceService(instance))}
                    footerAction={
                      <button
                        type="button"
                        className={cx(
                          buttonBase,
                          'justify-center border-line bg-canvas-soft text-bad hover:border-bad/40 hover:bg-bad/10',
                        )}
                        aria-label={`Remove ${name}`}
                        onClick={() => removeInstance(instance)}
                      >
                        <Icon name="trash" size={15} />
                        Remove
                      </button>
                    }
                  >
                    <InputField
                      label="Name"
                      hint="Shown on library cards, in the source filter, and in scan messages"
                      placeholder={`${app} 4K`}
                      required
                      value={instance.name}
                      onChange={value => updateInstance(instance.id, { name: value })}
                    />
                    <InputField
                      type="url"
                      label="Server URL"
                      hint="The /api/v3 path is added automatically"
                      placeholder={`https://${instance.kind}-4k.example.com`}
                      required
                      value={instance.url}
                      onChange={value => updateInstance(instance.id, { url: value })}
                    />
                    <InputField
                      type="password"
                      label="API key"
                      placeholder={`Enter the ${app} API key`}
                      required={
                        !instance.key_configured &&
                        !draft.credentials_problem &&
                        !draft.lost_credentials?.includes(instanceCredential(instance.id))
                      }
                      configured={instance.key_configured && !instance.key}
                      value={instance.key}
                      onChange={value => updateInstance(instance.id, { key: value })}
                    />
                    {torrentShown && (
                      <InputField
                        label="qBittorrent category"
                        hint={`Must match the category configured in ${name}`}
                        placeholder={`${instance.kind}-4k`}
                        value={instance.category}
                        onChange={value => updateInstance(instance.id, { category: value })}
                      />
                    )}
                    {usenetShown && (
                      <InputField
                        label="SABnzbd category"
                        hint={`Must match the category configured in ${name}`}
                        placeholder={`${instance.kind}-4k`}
                        value={instance.sabnzbd_category}
                        onChange={value => updateInstance(instance.id, { sabnzbd_category: value })}
                      />
                    )}
                    <LibraryScopeEditor
                      kind={instance.kind}
                      appName={name}
                      scope={instance.scope || EMPTY_LIBRARY_SCOPE}
                      onChange={scope => updateInstance(instance.id, { scope })}
                      canLoad={instanceConfigured(instance)}
                      loadOptions={() => loadScopeOptions(instanceService(instance))}
                    />
                  </IntegrationCard>
                </div>
              )
            })}
          </div>
        )}
        {!guidedSetup && (
          <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
            {(['sonarr', 'radarr'] as const).map(kind => (
              <button
                key={kind}
                type="button"
                className={cx(buttonBase, 'border-line bg-panel text-ink hover:bg-panel-raised')}
                disabled={instances.length >= 10}
                onClick={() => addInstance(kind)}
              >
                <Icon name="plus" size={16} />
                Add {ARR_NAMES[kind]} instance
              </button>
            ))}
            <span className="min-w-0 flex-1 basis-56 text-xs text-muted">
              {instances.length >= 10
                ? 'Ten additional instances is the limit.'
                : 'For a second library, such as a 4K or anime-only instance. Each one is scanned and shown separately.'}
            </span>
          </div>
        )}
      </div>
    </SettingsPanel>
  )
}

export default memo(LibraryPanel)
