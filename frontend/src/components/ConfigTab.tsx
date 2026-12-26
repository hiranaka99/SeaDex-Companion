import { findArrInstance, libraryConnected } from '../../../shared/arr-instances.js'
import { errorMessage } from '../../../shared/errors.js'
import { credentialNames, missingCredentials } from '../../../shared/lost-credentials.js'
import type { ArrKind, ConfigUpdate, PublicArrInstance, SecretConfigKey } from '../../../shared/contracts'
import { ARR_TAG_KEYS, ARR_TAG_PATTERN, EMPTY_LIBRARY_SCOPE, type ArrTagKey } from '../../../shared/settings'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useId, type SubmitEvent } from 'react'
import { createPortal } from 'react-dom'
import { type Config, type ResultItem, type ScanSchedule, type ScannedDataInfo, type Status } from '../types'
import * as api from '../api'
import { invalidateDownloadProgress } from '../download-store'
import Icon from './Icons'
import ConfirmDialog from './ConfirmDialog'
import { useToast } from './Toast'
import { buttonBase, buttonPrimary, cx } from '../styles'
import { ConfigSkeleton } from './config/parts'
import { scheduleErrors } from './config/ScheduleEditor'
import { SettingsTabs, type SettingsTabId } from './config/SettingsTabs'
import LostCredentials from './config/LostCredentials'
import LibraryPanel, { LIBRARY_FIELDS } from './config/LibraryPanel'
import DownloadsPanel, { DOWNLOADS_FIELDS } from './config/DownloadsPanel'
import PreferencesPanel, { PREFERENCES_FIELDS } from './config/PreferencesPanel'
import NotificationsPanel, { NOTIFICATIONS_FIELDS } from './config/NotificationsPanel'
import AutomationPanel, { AUTOMATION_FIELDS } from './config/AutomationPanel'
import GeneralPanel, { GENERAL_FIELDS } from './config/GeneralPanel'
import MaintenancePanel from './config/MaintenancePanel'
import { UnsavedChanges } from './config/unsaved-changes'
import { connectionOf, useConnectionTests } from '../useConnectionTests'
import { useProwlarrSearchStatus } from '../useProwlarrCoverage'
import { useShallowStable, useStableCallback } from '../useStable'
import {
  clearedSecrets,
  instanceConfigured,
  instanceService,
  KIND_NAMES,
  pickDraft,
  sameDraft,
  serviceOfField,
  SERVICE_IDS,
  SERVICES,
  withoutSavedFlags,
  type ConfigDraft,
  type DraftSetter,
  type IntegrationService,
  type Service,
} from '../config-services'

const scanSettings = (config: Config) =>
  JSON.stringify([
    config.release_preferences,
    config.tracker_mode,
    config.verify_release_files,
    config.sonarr_url,
    config.radarr_url,
    config.sonarr_scope,
    config.radarr_scope,
    (config.arr_instances || []).map(instance => [instance.id, instance.url, instance.scope, instance.key_configured]),
  ])

const tagProblem = (label: string | undefined) => {
  const trimmed = String(label ?? '').trim()
  return trimmed && !ARR_TAG_PATTERN.test(trimmed.toLowerCase())
    ? 'Use lowercase letters, digits, and hyphens only'
    : ''
}

const useDraftSlice = <K extends keyof ConfigDraft>(form: ConfigDraft, keys: readonly K[]) =>
  useShallowStable(pickDraft(form, keys))

interface RemovedInstance {
  instance: PublicArrInstance
  index: number
}

interface Props {
  active: boolean
  scanDisabled: boolean
  footerTarget: HTMLElement | null
  loadError: string
  onRetry: () => void
  config: Config | null
  status: Status
  username: string
  results: readonly ResultItem[]
  onRunScan: () => void
  onAccountUpdated: (username: string) => void
  onSaved: (config: Config) => void
  onScannedDataCleared: () => void
}

function ConfigTab({
  active,
  scanDisabled,
  footerTarget,
  loadError,
  onRetry,
  config,
  status,
  username,
  results,
  onRunScan,
  onAccountUpdated,
  onSaved,
  onScannedDataCleared,
}: Props) {
  const knownTrackers = useMemo(
    () =>
      [
        ...new Set(results.flatMap(result => result.releases.map(release => release.tracker.trim()).filter(Boolean))),
      ].sort((left, right) => left.localeCompare(right)),
    [results],
  )
  const formId = useId()
  const [form, setForm] = useState<ConfigDraft>({})
  const savedForm = useRef<ConfigDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [undoneRemovals, setUndoneRemovals] = useState<RemovedInstance[]>([])
  const [guidedSetup, setGuidedSetup] = useState(false)
  const [librarySource, setLibrarySource] = useState<'sonarr' | 'radarr'>('sonarr')
  const setupInitialized = useRef(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('library')
  const tabsAnchor = useRef<HTMLDivElement>(null)
  const [tabsStuck, setTabsStuck] = useState(false)
  const invalidSeen = useRef(false)
  const cleared = clearedSecrets(savedForm.current ?? {}, form)
  const dirty = Boolean(
    config && Object.keys(form).length && (!savedForm.current || !sameDraft(savedForm.current, form)),
  )
  const [pendingClear, setPendingClear] = useState<SecretConfigKey | null>(null)
  const [clearDataOpen, setClearDataOpen] = useState(false)
  const [clearingData, setClearingData] = useState(false)
  const [scannedData, setScannedData] = useState<ScannedDataInfo | null>(null)
  const [removeTagsOpen, setRemoveTagsOpen] = useState(false)
  const [removingTags, setRemovingTags] = useState(false)
  const toast = useToast()
  const tests = useConnectionTests(form, cleared)
  const { connections, connection, testingAll, test, failed } = tests
  const [searchStatusRefreshes, setSearchStatusRefreshes] = useState(0)
  const refreshSearchStatus = useCallback(() => setSearchStatusRefreshes(count => count + 1), [])
  const searchStatus = useProwlarrSearchStatus(
    config,
    active && settingsTab === 'downloads',
    JSON.stringify([
      status.running ? null : status.results_revision,
      Boolean(status.usenet_prefetch?.running),
      searchStatusRefreshes,
    ]),
  )

  const showConfig = useCallback((shown: Config) => {
    const next: ConfigDraft = {
      ...shown,
      scan_schedule: {
        ...shown.scan_schedule,
        times: [...shown.scan_schedule.times],
        weekdays: [...shown.scan_schedule.weekdays],
      },
    }
    savedForm.current = next
    setForm(next)
  }, [])

  useEffect(() => {
    if (!config) return
    if (!setupInitialized.current) {
      setupInitialized.current = true
      setGuidedSetup(!libraryConnected(config) && !config.credentials_problem && !config.lost_credentials?.length)
      if (config.radarr_url && !config.sonarr_url) setLibrarySource('radarr')
    }
    // A configuration that comes back unchanged must preserve an unsaved settings draft.
    if (savedForm.current && sameDraft(savedForm.current, config)) return
    showConfig(config)
  }, [config, showConfig])

  const scannedDataRequest = useRef(0)
  const scannedDataRevision = useRef<string | null>(null)
  const loadScannedData = useCallback((revision: string) => {
    const request = ++scannedDataRequest.current
    scannedDataRevision.current = revision
    void api
      .getScannedDataInfo()
      .then(info => {
        if (request === scannedDataRequest.current) setScannedData(info)
      })
      .catch(() => {
        if (request !== scannedDataRequest.current) return
        scannedDataRevision.current = null
        setScannedData(null)
      })
  }, [])
  const resultsRevision = status.results_revision
  useEffect(() => {
    if (!active) return
    const read = scannedDataRevision.current
    if (read !== null && (resultsRevision === undefined || resultsRevision === read)) return
    loadScannedData(resultsRevision ?? '')
  }, [active, resultsRevision, loadScannedData])

  const configLoaded = config !== null
  useEffect(() => {
    const anchor = tabsAnchor.current
    const pane = anchor?.closest('.app-scroll-pane')
    if (!anchor || !pane) return
    const observer = new IntersectionObserver(([entry]) => setTabsStuck(!entry.isIntersecting && active), {
      root: pane,
    })
    observer.observe(anchor)
    return () => observer.disconnect()
  }, [active, configLoaded])

  useEffect(() => {
    if (!dirty) return
    const prevent = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', prevent)
    return () => window.removeEventListener('beforeunload', prevent)
  }, [dirty])

  useEffect(() => {
    if (!active) {
      setPendingClear(null)
      setClearDataOpen(false)
      setRemoveTagsOpen(false)
    }
  }, [active])

  const set: DraftSetter = useStableCallback((name, value) => {
    setForm(current => ({ ...current, [name]: value }))
    const service = serviceOfField(String(name))
    if (service) tests.invalidate(service)
  })
  const setSchedule = useStableCallback((changes: Partial<ScanSchedule>) =>
    setForm(current =>
      current.scan_schedule ? { ...current, scan_schedule: { ...current.scan_schedule, ...changes } } : current,
    ),
  )
  const instances: PublicArrInstance[] = form.arr_instances || []
  const setInstances = (next: PublicArrInstance[]) => setForm(current => ({ ...current, arr_instances: next }))
  const updateInstance = useStableCallback((id: string, changes: Partial<PublicArrInstance>) => {
    setInstances(instances.map(instance => (instance.id === id ? { ...instance, ...changes } : instance)))
    if ('url' in changes || 'key' in changes) tests.invalidate(`arr:${id}`)
  })
  const addInstance = useStableCallback((kind: ArrKind) => {
    const taken = new Set(['sonarr', 'radarr', ...instances.map(instance => instance.name.trim().toLowerCase())])
    let number = 2
    while (taken.has(`${kind} ${number}`)) number += 1
    // Browsers leave crypto.randomUUID out of a page opened over plain HTTP.
    const bytes = crypto.getRandomValues(new Uint8Array(4))
    const id = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    setInstances([
      ...instances,
      {
        id,
        kind,
        name: `${KIND_NAMES[kind]} ${number}`,
        url: '',
        key: '',
        key_configured: false,
        category: `${kind}-anime`,
        sabnzbd_category: `${kind}-anime`,
        scope: EMPTY_LIBRARY_SCOPE,
      },
    ])
    window.requestAnimationFrame(() =>
      document.getElementById(`instance-${id}`)?.querySelector<HTMLInputElement>('input')?.focus(),
    )
  })
  const restoreInstance = useStableCallback(({ instance, index }: RemovedInstance) => {
    const keyLost =
      instance.key_configured && !savedForm.current?.arr_instances?.some(other => other.id === instance.id)
    if (keyLost) tests.invalidate(instanceService(instance))
    const restored = keyLost ? { ...instance, key_configured: false } : instance
    setForm(current => {
      const list = current.arr_instances || []
      return list.some(other => other.id === instance.id)
        ? current
        : { ...current, arr_instances: [...list.slice(0, index), restored, ...list.slice(index)] }
    })
  })
  // The answer to a save replaces the draft, so a removal undone while one runs is put back after it.
  useEffect(() => {
    if (saving || !undoneRemovals.length) return
    setUndoneRemovals([])
    undoneRemovals.forEach(restoreInstance)
  }, [saving, undoneRemovals, restoreInstance])
  const removeInstance = useStableCallback((instance: PublicArrInstance) => {
    const removed = { instance, index: instances.indexOf(instance) }
    setInstances(instances.filter(other => other.id !== instance.id))
    toast.show(`${instance.name} removed. Save the configuration to apply it.`, 'info', 12000, {
      label: 'Undo',
      onClick: () => setUndoneRemovals(current => [...current, removed]),
    })
  })
  const loadScopeOptions = useStableCallback((service: IntegrationService) =>
    api.getArrOptions(service, { ...form, clear_secrets: cleared }),
  )
  const openRemoveTags = useStableCallback(() => setRemoveTagsOpen(true))
  const openClearData = useStableCallback(() => setClearDataOpen(true))

  const clearSecret = (name: SecretConfigKey) => {
    set(name, '')
    setForm(current => ({ ...current, [`${name}_configured`]: false }))
    setPendingClear(null)
  }
  const configured = useShallowStable(
    Object.fromEntries(SERVICE_IDS.map(service => [service, SERVICES[service].configured(form)])) as Record<
      Service,
      boolean
    >,
  )
  const libraryConfigured = useShallowStable({ sonarr: configured.sonarr, radarr: configured.radarr })

  const schedule = form.scan_schedule ?? config?.scan_schedule
  const scheduleProblems = useMemo(() => (schedule ? scheduleErrors(schedule) : []), [schedule])
  const tagDraft = useDraftSlice(form, ARR_TAG_KEYS)
  const tagProblems = useMemo(
    () => Object.fromEntries(ARR_TAG_KEYS.map(key => [key, tagProblem(tagDraft[key])])) as Record<ArrTagKey, string>,
    [tagDraft],
  )
  const tagsInvalid = Boolean(form.arr_tags_enabled) && ARR_TAG_KEYS.some(key => tagProblems[key])

  const libraryDraft = useDraftSlice(form, LIBRARY_FIELDS)
  const downloadsDraft = useDraftSlice(form, DOWNLOADS_FIELDS)
  const preferencesDraft = useDraftSlice(form, PREFERENCES_FIELDS)
  const notificationsDraft = useDraftSlice(form, NOTIFICATIONS_FIELDS)
  const automationDraft = useDraftSlice(form, AUTOMATION_FIELDS)
  const generalDraft = useDraftSlice(form, GENERAL_FIELDS)

  const downloadMode = form.download_mode ?? 'torrent_only'
  const torrentShown = downloadMode !== 'usenet_only'
  const usenetShown = downloadMode !== 'torrent_only'
  const isRelevant = (service: Service) => {
    const { protocol } = SERVICES[service]
    return protocol === 'torrent' ? torrentShown : protocol === 'usenet' ? usenetShown : true
  }
  const shownDownloadServices = SERVICE_IDS.filter(
    service => (SERVICES[service].protocol || (service === 'prowlarr' && form.prowlarr_enabled)) && isRelevant(service),
  )

  const selectTab = (tab: SettingsTabId) => {
    setSettingsTab(tab)
    const anchor = tabsAnchor.current
    const pane = anchor?.closest('.app-scroll-pane')
    if (!anchor || !pane) return
    const top = anchor.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop
    if (pane.scrollTop > top) pane.scrollTop = top
  }

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!form.scan_schedule) return
    if (scheduleProblems.length) {
      selectTab('automation')
      toast.show('Fix the automatic scan schedule before saving', 'error')
      return
    }
    if (tagsInvalid) {
      selectTab('automation')
      toast.show('Fix the status tag names before saving', 'error')
      return
    }
    setSaving(true)
    const data: ConfigUpdate = {
      ...withoutSavedFlags(form),
      ...(form.arr_tags_enabled ? {} : pickDraft(savedForm.current ?? {}, ARR_TAG_KEYS)),
      clear_secrets: cleared,
    }
    try {
      const saved = await api.saveConfig(data)
      if (api.downloadClientsChanged(config, saved, data)) invalidateDownloadProgress()
      const rescan = config !== null && scanSettings(config) !== scanSettings(saved)
      showConfig(saved)
      onSaved(saved)
      toast.show(
        rescan
          ? 'Configuration saved. Scan the library to apply the new scope and preferences.'
          : 'Configuration saved',
        'success',
        rescan ? 12000 : undefined,
        rescan && !scanDisabled ? { label: 'Scan now', onClick: onRunScan } : undefined,
      )
    } catch (error) {
      toast.show('Could not save configuration: ' + errorMessage(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const removeTags = async () => {
    setRemovingTags(true)
    try {
      const result = await api.removeArrTags()
      toast.show(
        result.removed
          ? `Removed status tags from ${result.removed} title${result.removed === 1 ? '' : 's'}`
          : 'No title carried a status tag',
        'success',
      )
    } catch (error) {
      toast.show('Could not remove the status tags: ' + errorMessage(error), 'error')
      throw error
    } finally {
      setRemovingTags(false)
    }
  }

  const clearData = async () => {
    setClearingData(true)
    try {
      const result = await api.clearScannedData()
      onScannedDataCleared()
      setScannedData({ cache_entries: 0, results: 0, last_run: null, cache_valid: true, results_valid: true })
      loadScannedData(scannedDataRevision.current ?? '')
      toast.show(
        `Cleared ${result.cleared.results} saved result${result.cleared.results === 1 ? '' : 's'} and ${result.cleared.cacheEntries} cache entr${result.cleared.cacheEntries === 1 ? 'y' : 'ies'}`,
        'success',
      )
    } catch (error) {
      toast.show('Could not clear scanned data: ' + errorMessage(error), 'error')
      throw error
    } finally {
      setClearingData(false)
    }
  }

  const configuredServices: IntegrationService[] = [
    ...SERVICE_IDS.filter(service => configured[service] && isRelevant(service)),
    ...instances.filter(instanceConfigured).map(instanceService),
  ]
  const testAll = () => tests.testAll(configuredServices)

  if (!config || !schedule)
    return (
      <section>
        <header className="app-page-header mb-6">
          <h1 className="m-0 text-3xl font-extrabold tracking-tight">Configuration</h1>
        </header>
        {loadError ? (
          <div role="alert" className="rounded-xl border border-bad/30 bg-bad/8 p-4 text-sm text-bad">
            Could not load configuration: {loadError}
            <button type="button" className="ml-3 cursor-pointer font-bold text-accent-bright" onClick={onRetry}>
              Retry
            </button>
          </div>
        ) : (
          <ConfigSkeleton />
        )}
      </section>
    )
  const selectedInstanceSaved = Boolean(findArrInstance(config, librarySource)?.configured)
  const missing = missingCredentials({ ...config, lost_credentials: form.lost_credentials })
  const cacheInvalid = Boolean(scannedData && (!scannedData.cache_valid || !scannedData.results_valid))
  const tabAttention: Partial<Record<SettingsTabId, boolean>> = {
    library: failed(['sonarr', 'radarr', ...instances.map(instanceService)]),
    downloads: failed(shownDownloadServices),
    notifications: failed(['discord']),
    automation: scheduleProblems.length > 0 || tagsInvalid,
    maintenance: cacheInvalid,
  }
  const queuedWebhookScan = status.webhook_scan.queued
    ? status.webhook_scan.sources.length
      ? `A ${status.webhook_scan.sources.join(' + ')} scan is queued.`
      : 'An import check for a finished download is queued.'
    : null

  const saveControls = (
    <div className="configuration-save-controls flex flex-wrap items-center justify-between gap-3 max-[600px]:gap-2">
      <p className="relative m-0 text-xs text-muted" role="status">
        <Icon name="hard-drive" size={15} className="mr-1.5 inline" />
        {dirty ? (
          <>
            <span>Unsaved changes</span>
            <span className="max-[600px]:hidden"> · your draft is kept when switching tabs</span>
          </>
        ) : (
          <>
            <span className="max-[600px]:sr-only">All configuration changes saved</span>
            <span aria-hidden="true" className="hidden max-[600px]:inline">
              Saved
            </span>
          </>
        )}
      </p>
      <button type="submit" form={formId} className={cx(buttonPrimary, 'justify-center')} disabled={saving || !dirty}>
        {saving ? (
          <span className="size-4 animate-spin rounded-full border-2 border-current/30 border-t-current" />
        ) : (
          <Icon name="check" size={17} />
        )}{' '}
        {saving ? 'Saving…' : 'Save configuration'}
      </button>
    </div>
  )

  return (
    <section>
      <header className="app-page-header mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="m-0 text-3xl font-extrabold tracking-tight max-[600px]:text-2xl">Configuration</h1>
          <p className="mt-2 mb-0 text-sm text-muted">
            Connect your services. Credentials are encrypted locally and never returned to the browser.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={cx(buttonBase, 'border-accent/35 bg-accent/10 text-accent-bright hover:bg-accent/18')}
            onClick={() => void testAll()}
            disabled={testingAll || configuredServices.length === 0}
          >
            {testingAll ? (
              <span className="size-4 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
            ) : (
              <Icon name="refresh" size={15} />
            )}{' '}
            {testingAll ? 'Testing connections…' : 'Test connections'}
          </button>
          {!guidedSetup && (
            <button
              type="button"
              className={cx(buttonBase, 'border-line bg-panel text-ink')}
              onClick={() => {
                setGuidedSetup(true)
                selectTab('library')
              }}
            >
              Connection checklist
            </button>
          )}
        </div>
      </header>
      {config.credentials_problem && (
        <div role="alert" className="mb-4 rounded-xl border border-bad/30 bg-bad/8 px-4 py-3 text-sm text-ink">
          <strong className="block text-bad">Your saved credentials cannot be read</strong>
          <p className="mt-1 mb-0 wrap-anywhere">{config.credentials_problem}</p>
          <p className="mt-1 mb-0">
            Put back the key file they were saved with and reload this page, or enter all your passwords and API keys
            again and then save. Saving a new one replaces all the saved ones. Scans wait until then.
          </p>
          {missing.length > 0 && (
            <p className="mt-1 mb-0">Without the key file, enter these again: {credentialNames(missing)}.</p>
          )}
        </div>
      )}
      {!config.credentials_problem && missing.length > 0 && (
        <LostCredentials
          missing={missing}
          onNotNeeded={id =>
            set(
              'lost_credentials',
              form.lost_credentials?.filter(other => other !== id),
            )
          }
        />
      )}
      {guidedSetup && (
        <section
          className="mb-4 rounded-card border border-accent/25 bg-accent/6 p-4"
          aria-label="Connection checklist"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-base font-bold">Connect your library</h2>
            <button
              type="button"
              className="touch-target cursor-pointer rounded-lg px-2 text-xs font-semibold text-accent-bright hover:bg-accent/10"
              onClick={() => setGuidedSetup(false)}
            >
              Show all settings
            </button>
          </div>
          <ol className="m-0 grid list-none gap-2 p-0 text-xs sm:grid-cols-3">
            <li>
              <strong className="block text-ink">1. Connect & test</strong>
              <span className="text-muted">
                {connection(librarySource).phase === 'success'
                  ? 'Connection tested'
                  : 'Enter a URL and API key, then test'}
              </span>
            </li>
            <li>
              <strong className="block text-ink">2. Save connection</strong>
              <span className="text-muted">
                {selectedInstanceSaved && !dirty ? 'Connection saved' : 'Use Save configuration below'}
              </span>
            </li>
            <li className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <strong className="block text-ink">3. Scan library</strong>
                <span className="text-muted">{status.running ? 'Scan in progress' : 'Find your first upgrades'}</span>
              </div>
              <button
                type="button"
                className={cx(buttonBase, 'border-accent/35 bg-accent/10 text-accent-bright')}
                disabled={!selectedInstanceSaved || dirty || scanDisabled}
                onClick={() => {
                  onRunScan()
                  setGuidedSetup(false)
                }}
              >
                Scan library
              </button>
            </li>
          </ol>
        </section>
      )}
      <div ref={tabsAnchor} aria-hidden="true" />
      <div className="configuration-tabs border-b border-line" data-stuck={tabsStuck ? '' : undefined}>
        <SettingsTabs base={formId} active={settingsTab} attention={tabAttention} onSelect={selectTab} />
      </div>
      <form
        id={formId}
        onSubmit={event => void submit(event)}
        onInvalidCapture={event => {
          if (event.target instanceof HTMLElement) {
            // The first invalid field decides the section to show. Reveal its panel at once so the browser can
            // focus the field and explain the problem; the state change then keeps that section selected.
            const panel = event.target.closest<HTMLElement>('[data-settings-tab]')
            if (!invalidSeen.current) {
              invalidSeen.current = true
              window.setTimeout(() => {
                invalidSeen.current = false
              })
              if (panel?.hidden) {
                panel.parentElement?.querySelectorAll<HTMLElement>('[data-settings-tab]').forEach(other => {
                  other.hidden = other !== panel
                })
                selectTab(panel.dataset.settingsTab as SettingsTabId)
              }
            }
            let disclosure = event.target.closest('details')
            while (disclosure) {
              disclosure.open = true
              disclosure = disclosure.parentElement?.closest('details') || null
            }
          }
        }}
      >
        <fieldset disabled={saving} className="configuration-disclosures m-0 min-w-0 border-0 p-0">
          <UnsavedChanges value={dirty}>
            <LibraryPanel
              base={formId}
              active={settingsTab === 'library'}
              draft={libraryDraft}
              configured={libraryConfigured}
              connections={connections}
              guidedSetup={guidedSetup}
              librarySource={librarySource}
              torrentShown={torrentShown}
              usenetShown={usenetShown}
              onLibrarySource={setLibrarySource}
              set={set}
              onClearSecret={setPendingClear}
              onTest={test}
              loadScopeOptions={loadScopeOptions}
              updateInstance={updateInstance}
              addInstance={addInstance}
              removeInstance={removeInstance}
            />
            <DownloadsPanel
              base={formId}
              active={settingsTab === 'downloads'}
              draft={downloadsDraft}
              configured={configured}
              connections={connections}
              searchStatus={searchStatus}
              onRefreshSearchStatus={refreshSearchStatus}
              set={set}
              onClearSecret={setPendingClear}
              onTest={test}
            />
            <PreferencesPanel
              base={formId}
              active={settingsTab === 'preferences'}
              draft={preferencesDraft}
              knownTrackers={knownTrackers}
              set={set}
            />
            <NotificationsPanel
              base={formId}
              active={settingsTab === 'notifications'}
              draft={notificationsDraft}
              configured={configured.discord}
              connection={connectionOf(connections, 'discord')}
              set={set}
              onClearSecret={setPendingClear}
              onTest={test}
            />
            <AutomationPanel
              base={formId}
              active={settingsTab === 'automation'}
              draft={automationDraft}
              schedule={schedule}
              savedSchedule={config.scan_schedule}
              scheduleErrors={scheduleProblems}
              tagProblems={tagProblems}
              nextCheck={status.next_check}
              queuedWebhookScan={queuedWebhookScan}
              scanDisabled={scanDisabled}
              removingTags={removingTags}
              set={set}
              onScheduleChange={setSchedule}
              onRunScan={onRunScan}
              onRemoveTags={openRemoveTags}
            />
            <GeneralPanel
              base={formId}
              active={settingsTab === 'general'}
              draft={generalDraft}
              savedFormat={config.datetime_format}
              lastRun={status.last_run}
              username={username}
              set={set}
              onAccountUpdated={onAccountUpdated}
            />
            <MaintenancePanel
              base={formId}
              active={settingsTab === 'maintenance'}
              scannedData={scannedData}
              cacheInvalid={cacheInvalid}
              clearingData={clearingData}
              onClearData={openClearData}
            />
          </UnsavedChanges>
        </fieldset>
      </form>
      {active && (footerTarget ? createPortal(saveControls, footerTarget) : saveControls)}
      {pendingClear !== null && (
        <ConfirmDialog
          open
          title="Clear stored credential?"
          description="The credential will be removed when you save the configuration. You can enter a replacement before saving."
          confirmLabel="Clear credential"
          dangerous
          onConfirm={() => clearSecret(pendingClear)}
          onClose={() => setPendingClear(null)}
        />
      )}
      {removeTagsOpen && (
        <ConfirmDialog
          open
          title="Remove status tags?"
          description={`The tags ${
            ARR_TAG_KEYS.map(key => config[key])
              .filter(Boolean)
              .join(', ') || 'named in the settings'
          } are removed from every series and movie in Sonarr and Radarr. Nothing else changes there. They return with the next scan while status tags stay enabled.`}
          confirmLabel="Remove tags"
          dangerous
          onConfirm={removeTags}
          onClose={() => setRemoveTagsOpen(false)}
        />
      )}
      {clearDataOpen && (
        <ConfirmDialog
          open
          title="Clear scanned data?"
          description="This removes all saved scan results and AniList cache entries. Your configuration, notification history, and torrent ownership records will remain. Run a new scan to rebuild the data."
          confirmLabel="Clear scanned data"
          dangerous
          onConfirm={clearData}
          onClose={() => setClearDataOpen(false)}
        />
      )}
    </section>
  )
}

export default memo(ConfigTab)
