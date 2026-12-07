import { useCallback, useEffect, useRef, useState } from 'react'
import * as api from './api'
import { setDateTimeFormat } from './datetime'
import { keepUnchangedStatus, publishStatusUpdatedAt } from './status-poll'
import type { Config, ResultItem, Status } from './types'

const INITIAL_STATUS: Status = {
  running: false,
  progress: 0,
  total: 0,
  message: 'Idle',
  error: null,
  cancelled: false,
  trigger: null,
  source_errors: {},
  last_run: null,
  next_check: null,
  webhook_scan: { queued: false, due_at: null, sources: [] },
}

const POLL_SCANNING_MS = 1500
const POLL_PREFETCHING_MS = 4000
const POLL_IDLE_MS = 10_000
const POLL_RETRY_MS = 3000
/**
 * A running scan publishes results after every title. The whole list is reloaded this often at most,
 * and once more when the scan ends; reloading it for every title would download the library hundreds of times.
 */
const SCAN_RESULTS_REFRESH_MS = 10_000

/**
 * Server state the whole app reads: scan status (polled), scan results (reloaded when their
 * revision changes) and configuration. All three are asked for together on mount; the results name
 * their revision, so the first status poll does not read them again. Every response is checked
 * against the request that is current when it arrives, so a slow answer never overwrites a newer one.
 */
export function useLibraryData() {
  const [status, setStatus] = useState<Status>(INITIAL_STATUS)
  const [statusError, setStatusError] = useState('')
  const [results, setResults] = useState<ResultItem[]>([])
  const [lastRun, setLastRun] = useState<string | null>(null)
  const [resultsLoading, setResultsLoading] = useState(true)
  const [resultsError, setResultsError] = useState('')
  const [config, setConfig] = useState<Config | null>(null)
  const [configError, setConfigError] = useState('')
  /** Finish time of a scan that completed while the app was open, until its banner is dismissed. */
  const [scanCompleted, setScanCompleted] = useState<string | null>(null)
  const [scanCancelledDismissed, setScanCancelledDismissed] = useState(false)

  const mounted = useRef(true)
  const pollTimer = useRef<number | null>(null)
  const pollGeneration = useRef(0)
  const resultsRequest = useRef(0)
  /** The results read on its way, which a status poll waits for instead of reading the results again. */
  const pendingResults = useRef<Promise<void> | null>(null)
  const lastLoadedRevision = useRef<string | undefined>(undefined)
  const lastResultsLoad = useRef(0)
  const scanWasRunning = useRef(false)
  const statusInitialized = useRef(false)
  const lastSeenRun = useRef<string | null>(null)

  const loadResults = useCallback((generation?: number) => {
    const request = ++resultsRequest.current
    const current = () =>
      mounted.current &&
      request === resultsRequest.current &&
      (generation === undefined || generation === pollGeneration.current)
    const read = async () => {
      try {
        const data = await api.getResults()
        if (!current()) return
        lastLoadedRevision.current = data.results_revision
        lastResultsLoad.current = Date.now()
        setResults(data.results || [])
        setLastRun(data.last_run || null)
        setResultsError('')
      } catch (error) {
        if (!current()) return
        console.error('Failed to load results:', error)
        setResultsError(error instanceof Error ? error.message : 'Could not load scanned results')
      } finally {
        if (current()) setResultsLoading(false)
      }
    }
    const load = read().finally(() => {
      if (pendingResults.current === load) pendingResults.current = null
    })
    pendingResults.current = load
    return load
  }, [])

  const pollStatus = useCallback(
    async (generation: number): Promise<void> => {
      const current = () => mounted.current && generation === pollGeneration.current
      const pollAgainIn = (delay: number) => {
        pollTimer.current = window.setTimeout(() => void pollStatus(generation), delay)
      }
      // Once it has its first answer, a background tab asks nothing; showing it again polls at once.
      if (document.hidden && statusInitialized.current) {
        pollAgainIn(POLL_IDLE_MS)
        return
      }
      try {
        const next = await api.getStatus()
        if (!current()) return
        if (next.running || !next.cancelled) setScanCancelledDismissed(false)
        if (next.running || next.error || next.cancelled) setScanCompleted(null)
        const completedSinceLastPoll =
          statusInitialized.current && Boolean(next.last_run) && next.last_run !== lastSeenRun.current
        if ((scanWasRunning.current || completedSinceLastPoll) && !next.running && !next.error && !next.cancelled)
          setScanCompleted(next.last_run || 'just now')
        scanWasRunning.current = next.running
        lastSeenRun.current = next.last_run
        statusInitialized.current = true
        // A poll that reports nothing new keeps the status shown, so nothing that reads it re-renders.
        setStatus(shown => keepUnchangedStatus(shown, next))
        setStatusError('')
        publishStatusUpdatedAt(new Date())
        // Results still on their way, such as those asked for on mount, may already be of this revision.
        if (pendingResults.current) await pendingResults.current
        if (!current()) return
        const resultsChanged = !next.results_revision || next.results_revision !== lastLoadedRevision.current
        const resultsDue = !next.running || Date.now() - lastResultsLoad.current >= SCAN_RESULTS_REFRESH_MS
        if (resultsChanged && resultsDue) await loadResults(generation)
        if (!current()) return
        pollAgainIn(
          next.running ? POLL_SCANNING_MS : next.usenet_prefetch?.running ? POLL_PREFETCHING_MS : POLL_IDLE_MS,
        )
      } catch (error) {
        console.error('Status poll failed:', error)
        if (!current()) return
        setStatusError(error instanceof Error ? error.message : 'Could not connect to the server')
        pollAgainIn(POLL_RETRY_MS)
      }
    },
    [loadResults],
  )

  /** Drops the pending poll and starts a fresh polling chain right away. */
  const restartPolling = useCallback(() => {
    if (pollTimer.current) window.clearTimeout(pollTimer.current)
    pollTimer.current = null
    void pollStatus(++pollGeneration.current)
  }, [pollStatus])

  const loadConfig = useCallback(async () => {
    try {
      const loaded = await api.getConfig()
      setDateTimeFormat(loaded.datetime_format)
      setConfig(loaded)
      setConfigError('')
    } catch (error) {
      console.error('Failed to load config:', error)
      setConfigError(error instanceof Error ? error.message : 'Could not load configuration')
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    const generation = ++pollGeneration.current
    void loadConfig()
    // The results do not wait for the status: they carry their revision, which the status poll compares.
    void loadResults()
    void pollStatus(generation)
    const catchUp = () => {
      if (document.hidden) return
      if (pollTimer.current) window.clearTimeout(pollTimer.current)
      pollTimer.current = null
      void pollStatus(++pollGeneration.current)
    }
    document.addEventListener('visibilitychange', catchUp)
    return () => {
      mounted.current = false
      pollGeneration.current += 1
      if (pollTimer.current) window.clearTimeout(pollTimer.current)
      document.removeEventListener('visibilitychange', catchUp)
      // The next session, after signing in again, has not been answered yet.
      publishStatusUpdatedAt(null)
    }
  }, [loadConfig, loadResults, pollStatus])

  /**
   * Asks the server for a scan of the library, or of the one title a library key names, and shows it as running
   * at once. Rejects when the server refuses.
   */
  const startScan = useCallback(
    async (libraryKey?: string) => {
      setScanCompleted(null)
      const started = await api.startScan(libraryKey)
      if (!started.ok) throw new Error(started.error || 'Could not start scan')
      setScanCancelledDismissed(false)
      scanWasRunning.current = true
      setStatus({ ...INITIAL_STATUS, running: true, message: 'Starting scan…' })
      restartPolling()
    },
    [restartPolling],
  )

  const reloadResults = useCallback(async () => {
    await loadResults()
  }, [loadResults])

  const { cancelled } = status
  const dismissScan = useCallback(() => {
    setScanCompleted(null)
    setScanCancelledDismissed(cancelled)
  }, [cancelled])

  const applySavedConfig = useCallback((saved: Config) => {
    setDateTimeFormat(saved.datetime_format)
    setConfig(saved)
  }, [])

  /** Empties the shown results after the server cleared its scanned data. */
  const clearResults = useCallback(() => {
    resultsRequest.current += 1
    lastLoadedRevision.current = undefined
    setResults([])
    setLastRun(null)
    setStatus(previous => ({
      ...INITIAL_STATUS,
      next_check: previous.next_check,
      webhook_scan: previous.webhook_scan,
    }))
    setResultsError('')
    setScanCompleted(null)
  }, [])

  // Every callback keeps its identity across polls, so the memoized pages and cards they reach do not re-render.
  return {
    status,
    statusError,
    results,
    lastRun,
    resultsLoading,
    resultsError,
    config,
    configError,
    scanCompleted,
    scanCancelledDismissed,
    loadConfig,
    reloadResults,
    restartPolling,
    startScan,
    dismissScan,
    applySavedConfig,
    clearResults,
  }
}
