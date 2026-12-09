import { formatLocaleTime } from '../../shared/datetime-format.js'
import { errorMessage } from '../../shared/errors.js'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import TopBar from './components/TopBar'
import AnimeTab from './components/AnimeTab'
import ConfirmDialog from './components/ConfirmDialog'
import OperationCenter, { isScanNoticeVisible } from './components/OperationCenter'
import SidebarResizer from './components/SidebarResizer'
import ErrorBoundary, { PageErrorFallback } from './components/ErrorBoundary'
import { useToast } from './components/Toast'
import type { AuthState, LibraryFilterRequest, TabId } from './types'
import * as api from './api'
import { useBulkOperationRunning, useBulkReviewRequest } from './useBulkOperation'
import { useHashTab } from './useHashTab'
import { useLibraryData } from './useLibraryData'
import { getStatusUpdatedAt, subscribeStatusUpdatedAt } from './status-store'
import { useProwlarrCoverage } from './useProwlarrCoverage'
import { useSidebar } from './useSidebar'
import { useMobileLayout } from './useMediaQuery'
import { whenIdle } from './deferred'
import { AuthPage, ConfigTab, DEFERRED_PAGES, HistoryTab, LogTab, preloadLikelyParts } from './deferred-parts'

/** Fetches the page a navigation button leads to as soon as the pointer or focus reaches the button. */
const preloadPage = (tab: TabId) => DEFERRED_PAGES[tab]?.preload()

const pageLoading = (
  <p className="py-16 text-center text-sm text-muted" role="status">
    Loading…
  </p>
)

/** The mobile "Updated …" line, the only part of the shell that re-renders on every status poll. */
function StatusUpdatedAt() {
  const updatedAt = useSyncExternalStore(subscribeStatusUpdatedAt, getStatusUpdatedAt)
  return updatedAt && <span>Updated {formatLocaleTime(updatedAt)}</span>
}

interface AuthenticatedAppProps {
  username: string
  onLogout: () => void
  onAccountUpdated: (username: string) => void
}

/** The signed-in shell: sidebar, operation banners and the four pages over one shared copy of the server state. */
function AuthenticatedApp({ username, onLogout, onAccountUpdated }: AuthenticatedAppProps) {
  const { tab, changeTab, visited } = useHashTab()
  const sidebar = useSidebar()
  const library = useLibraryData()
  const bulkRunning = useBulkOperationRunning()
  const toast = useToast()
  const mobile = useMobileLayout()
  const [openResultKey, setOpenResultKey] = useState<string | null>(null)
  const [libraryFilter, setLibraryFilter] = useState<(LibraryFilterRequest & { id: number }) | null>(null)
  const [configFooterTarget, setConfigFooterTarget] = useState<HTMLDivElement | null>(null)
  const { status, config, scanCompleted, scanCancelledDismissed } = library
  // The library also needs what Prowlarr's indexers cover; settings keep the plain saved configuration.
  const libraryConfig = useProwlarrCoverage(config, library.results, !library.resultsLoading)
  const busy = status.running || bulkRunning

  // Reviewing the current batch, from either operation banner, opens the library where the review lives.
  useBulkReviewRequest(() => changeTab('anime'))

  // Fetch the other pages and the dialogs once the results are in and the browser is idle, so they never compete
  // with the boot requests for connections, and opening one later neither waits for the network nor shows a placeholder.
  // Each part is fetched once, so a later reload of the results fetches nothing again.
  const { resultsLoading } = library
  useEffect(() => (resultsLoading ? undefined : whenIdle(preloadLikelyParts)), [resultsLoading])

  const handleResultOpened = useCallback(() => setOpenResultKey(null), [])
  const handleOpenHistoryResult = useCallback(
    (key: string) => {
      setOpenResultKey(key)
      changeTab('anime')
    },
    [changeTab],
  )
  // Every callback handed to the top bar, the pages and the cards keeps its identity across renders, so a poll or
  // progress tick that re-renders this shell does not re-render them.
  const openConfig = useCallback(() => changeTab('config'), [changeTab])
  const openLibrary = useCallback(() => changeTab('anime'), [changeTab])
  const openLog = useCallback(() => changeTab('log'), [changeTab])
  const openFilteredLibrary = useCallback(
    (filter: LibraryFilterRequest) => {
      setLibraryFilter(current => ({ ...filter, id: (current?.id ?? 0) + 1 }))
      changeTab('anime')
    },
    [changeTab],
  )

  // Read when a scan is asked for, so the scan callback need not change whenever an operation starts or ends.
  const busyNow = useRef(busy)
  useEffect(() => {
    busyNow.current = busy
  }, [busy])
  const { startScan } = library
  /** Scans the whole library, or only the title a library key names, as after a manual match fix. */
  const scanLibrary = useCallback(
    (libraryKey?: string) => {
      if (busyNow.current) return
      startScan(libraryKey).catch((error: unknown) =>
        toast.show('Could not start scan: ' + errorMessage(error), 'error'),
      )
    },
    [startScan, toast],
  )
  const runScan = useCallback(() => scanLibrary(), [scanLibrary])

  const cancelScan = useCallback(() => {
    api.cancelScan().then(
      () => toast.show('Cancelling scan…', 'info'),
      (error: unknown) => toast.show(`Could not cancel scan: ${errorMessage(error)}`, 'error'),
    )
  }, [toast])

  const { reloadResults, loadConfig, dismissScan } = library
  const reloadShownResults = useCallback(() => void reloadResults(), [reloadResults])
  const retryConfig = useCallback(() => void loadConfig(), [loadConfig])

  const operations = useMemo(
    () => ({
      status,
      scanCompleted,
      scanCancelledDismissed,
      onCancelScan: cancelScan,
      onRetryScan: runScan,
      onOpenConfig: openConfig,
      onDismissScan: dismissScan,
    }),
    [status, scanCompleted, scanCancelledDismissed, cancelScan, runScan, openConfig, dismissScan],
  )

  return (
    <div
      ref={sidebar.shellRef}
      className="app-shell relative grid h-dvh grid-cols-[var(--sidebar)_minmax(0,1fr)] overflow-hidden max-[900px]:grid-cols-1"
      style={{ ['--sidebar' as string]: `${sidebar.width}px` }}
    >
      <TopBar
        tab={tab}
        onTabChange={changeTab}
        onTabIntent={preloadPage}
        username={username}
        onLogout={onLogout}
        collapsed={sidebar.collapsed}
        onToggleCollapsed={sidebar.toggleCollapsed}
        {...operations}
      />
      <SidebarResizer sidebar={sidebar} />
      <main className="flex min-h-0 min-w-0 flex-col overflow-hidden">
        <div
          className={`app-scroll-pane app-scrollbar relative min-h-0 flex-1 overflow-y-auto px-8 max-[1200px]:px-6 max-[900px]:px-4 ${tab === 'config' ? 'pb-4' : 'pb-14 mobile-content-clearance'} ${tab === 'log' ? 'log-main-pane' : ''}`}
        >
          <div className={`app-content pt-7 ${tab === 'log' ? 'flex h-full min-h-0 flex-col' : ''}`}>
            {mobile && <OperationCenter {...operations} onOpenLibrary={openLibrary} />}
            {mobile && (
              <div
                className="connection-status mb-4 flex shrink-0 flex-wrap items-center gap-3 text-xs text-muted"
                role={library.statusError ? 'alert' : undefined}
              >
                {library.statusError ? (
                  <>
                    <span className="text-bad">
                      Connection lost: {library.statusError}. Displayed data may be outdated.
                    </span>
                    <button
                      type="button"
                      className="cursor-pointer font-bold text-accent-bright"
                      onClick={library.restartPolling}
                    >
                      Retry connection
                    </button>
                  </>
                ) : (
                  <StatusUpdatedAt />
                )}
              </div>
            )}
            <div hidden={tab !== 'anime'}>
              <ErrorBoundary
                fallback={(error, reset) => <PageErrorFallback error={error} reset={reset} what="The library" />}
              >
                <AnimeTab
                  active={tab === 'anime'}
                  openResultKey={openResultKey}
                  onResultOpened={handleResultOpened}
                  results={library.results}
                  config={libraryConfig}
                  scanStatus={status}
                  lastRun={library.lastRun}
                  onScan={runScan}
                  onRescanTitle={scanLibrary}
                  loading={library.resultsLoading}
                  loadError={library.resultsError}
                  onReloadResults={reloadShownResults}
                  onOpenConfig={openConfig}
                  scanNoticeVisible={isScanNoticeVisible(status, scanCompleted, scanCancelledDismissed)}
                  onChangeResults={library.changeResults}
                  filterRequest={libraryFilter}
                />
              </ErrorBoundary>
            </div>
            {visited.has('history') && (
              <div hidden={tab !== 'history'}>
                <ErrorBoundary
                  fallback={(error, reset) => <PageErrorFallback error={error} reset={reset} what="Scan history" />}
                >
                  <Suspense fallback={pageLoading}>
                    <HistoryTab
                      active={tab === 'history'}
                      results={library.results}
                      resultsLoading={library.resultsLoading}
                      resultsError={library.resultsError}
                      lastRun={status.last_run}
                      scanRunning={status.running}
                      scanDisabled={busy}
                      onScan={runScan}
                      onOpenResult={handleOpenHistoryResult}
                      onOpenLibrary={openFilteredLibrary}
                      onOpenLog={openLog}
                    />
                  </Suspense>
                </ErrorBoundary>
              </div>
            )}
            {visited.has('config') && (
              <div hidden={tab !== 'config'}>
                <ErrorBoundary
                  fallback={(error, reset) => <PageErrorFallback error={error} reset={reset} what="Configuration" />}
                >
                  <Suspense fallback={pageLoading}>
                    <ConfigTab
                      active={tab === 'config'}
                      scanDisabled={busy}
                      footerTarget={configFooterTarget}
                      loadError={library.configError}
                      onRetry={retryConfig}
                      config={config}
                      status={status}
                      username={username}
                      results={library.results}
                      onRunScan={runScan}
                      onAccountUpdated={onAccountUpdated}
                      onSaved={library.applySavedConfig}
                      onScannedDataCleared={library.clearResults}
                    />
                  </Suspense>
                </ErrorBoundary>
              </div>
            )}
            {visited.has('log') && (
              <div hidden={tab !== 'log'} className="flex min-h-0 flex-1 flex-col">
                <ErrorBoundary
                  fallback={(error, reset) => <PageErrorFallback error={error} reset={reset} what="The server log" />}
                >
                  <Suspense fallback={pageLoading}>
                    <LogTab active={tab === 'log'} />
                  </Suspense>
                </ErrorBoundary>
              </div>
            )}
          </div>
        </div>
        <div
          ref={setConfigFooterTarget}
          hidden={tab !== 'config' || !config}
          className="configuration-footer shrink-0 border-t border-line bg-canvas px-8 py-4 max-[1200px]:px-6 max-[900px]:px-4"
        />
      </main>
    </div>
  )
}

export default function App() {
  const [auth, setAuth] = useState<AuthState | null>(null)
  const [loadError, setLoadError] = useState('')
  const [logoutOpen, setLogoutOpen] = useState(false)
  const toast = useToast()
  const authRequest = useRef(0)

  const refreshAuth = useCallback(async () => {
    const request = ++authRequest.current
    try {
      const status = await api.getAuthStatus()
      if (request !== authRequest.current) return
      setAuth(status)
      setLoadError('')
    } catch (caught) {
      if (request !== authRequest.current) return
      setLoadError((caught instanceof Error && caught.message) || 'Could not load authentication status')
    }
  }, [])

  useEffect(() => {
    void refreshAuth()
    const authenticationRequired = () => {
      void refreshAuth()
    }
    window.addEventListener(api.AUTH_REQUIRED_EVENT, authenticationRequired)
    return () => {
      authRequest.current += 1
      window.removeEventListener(api.AUTH_REQUIRED_EVENT, authenticationRequired)
    }
  }, [refreshAuth])

  const openLogout = useCallback(() => setLogoutOpen(true), [])
  const updateAccount = useCallback(
    (username: string) => setAuth(current => (current ? { ...current, username } : current)),
    [],
  )

  const handleLogout = async () => {
    try {
      await api.logout()
      authRequest.current += 1
      setAuth({ setup_required: false, authenticated: false, username: null })
    } catch (caught) {
      toast.show('Could not log out: ' + ((caught instanceof Error && caught.message) || 'Unknown error'), 'error')
      throw caught
    }
  }

  if (loadError && !auth) {
    return (
      <main className="grid min-h-screen place-items-center px-4 text-center">
        <div>
          <p className="text-bad">{loadError}</p>
          <button type="button" className="cursor-pointer text-accent-bright" onClick={() => void refreshAuth()}>
            Try again
          </button>
        </div>
      </main>
    )
  }
  const appLoading = <main className="grid min-h-screen place-items-center text-sm text-muted">Loading…</main>
  if (!auth) return appLoading
  if (!auth.authenticated)
    return (
      <Suspense fallback={appLoading}>
        <AuthPage
          setupRequired={auth.setup_required}
          onAuthenticated={status => {
            authRequest.current += 1
            setLoadError('')
            setAuth(status)
          }}
        />
      </Suspense>
    )
  return (
    <>
      <AuthenticatedApp
        username={auth.username || 'Administrator'}
        onLogout={openLogout}
        onAccountUpdated={updateAccount}
      />
      <ConfirmDialog
        open={logoutOpen}
        title="Log out?"
        description="You will need your administrator password to return."
        confirmLabel="Log out"
        onConfirm={handleLogout}
        onClose={() => setLogoutOpen(false)}
      />
    </>
  )
}
