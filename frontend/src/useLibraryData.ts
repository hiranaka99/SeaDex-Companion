import { useCallback, useEffect, useRef, useState } from 'react'
import * as api from './api'
import { downloadSpace } from './download-space'
import { setDateTimeFormat } from './datetime'
import { titleFiles } from './title-files'
import { keepUnchangedStatus, restartStatus, subscribeStatus } from './status-store'
import type { Config, ResultItem, Status } from './types'
import type { ResultsMutation } from '../../shared/contracts'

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

const SCAN_RESULTS_REFRESH_MS = 10_000

interface StatusAsked {
  generation: number
  changesBefore: number
  changing: boolean
}

export function useLibraryData() {
  const [status, setStatus] = useState<Status>(INITIAL_STATUS)
  const [statusError, setStatusError] = useState('')
  const [results, setResults] = useState<ResultItem[]>([])
  const [lastRun, setLastRun] = useState<string | null>(null)
  const [resultsLoading, setResultsLoading] = useState(true)
  const [resultsError, setResultsError] = useState('')
  const [config, setConfig] = useState<Config | null>(null)
  const [configError, setConfigError] = useState('')
  const [scanCompleted, setScanCompleted] = useState<string | null>(null)
  const [scanCancelledDismissed, setScanCancelledDismissed] = useState(false)

  const mounted = useRef(true)
  const pollGeneration = useRef(0)
  const resultsRequest = useRef(0)
  const pendingResults = useRef<Promise<void> | null>(null)
  const lastLoadedRevision = useRef<string | undefined>(undefined)
  const takeRevision = useCallback((revision: string | undefined) => {
    lastLoadedRevision.current = revision
    titleFiles.setRevision(revision)
  }, [])
  const lastResultsLoad = useRef(0)
  const scanWasRunning = useRef(false)
  const statusInitialized = useRef(false)
  const lastSeenRun = useRef<string | null>(null)
  const shownResults = useRef<ResultItem[]>([])
  /**
   * Changes sent so far, and how many are not answered yet. A status read while a change was on its way may name the
   * revision before it, so it does not read the results again: the change's answer says whether they are current.
   */
  const changesSent = useRef(0)
  const changesPending = useRef(0)

  const showResults = useCallback((next: ResultItem[]) => {
    shownResults.current = next
    setResults(next)
  }, [])

  const loadResults = useCallback(
    (generation?: number) => {
      const request = ++resultsRequest.current
      const current = () =>
        mounted.current &&
        request === resultsRequest.current &&
        (generation === undefined || generation === pollGeneration.current)
      const read = async () => {
        try {
          const data = await api.getResults()
          if (!current()) return
          takeRevision(data.results_revision)
          lastResultsLoad.current = Date.now()
          showResults(data.results || [])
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
    },
    [showResults, takeRevision],
  )

  const takeStatus = useCallback(
    async (polled: Status, { generation, changesBefore, changing }: StatusAsked): Promise<boolean> => {
      const current = () => mounted.current && generation === pollGeneration.current
      const { active_downloads: _activeDownloads, active_download_job_id: _activeJob, ...next } = polled
      if (!current()) return false
      const crossedChange = changing || changesSent.current !== changesBefore
      if (next.running || !next.cancelled) setScanCancelledDismissed(false)
      if (next.running || next.error || next.cancelled) setScanCompleted(null)
      const completedSinceLastPoll =
        statusInitialized.current && Boolean(next.last_run) && next.last_run !== lastSeenRun.current
      if ((scanWasRunning.current || completedSinceLastPoll) && !next.running && !next.error && !next.cancelled)
        setScanCompleted(next.last_run || 'just now')
      scanWasRunning.current = next.running
      lastSeenRun.current = next.last_run
      statusInitialized.current = true
      setStatus(shown => keepUnchangedStatus(shown, next))
      setStatusError('')
      if (pendingResults.current) await pendingResults.current
      if (!current()) return false
      const resultsChanged =
        !crossedChange && (!next.results_revision || next.results_revision !== lastLoadedRevision.current)
      const resultsDue = !next.running || Date.now() - lastResultsLoad.current >= SCAN_RESULTS_REFRESH_MS
      if (resultsChanged && resultsDue) await loadResults(generation)
      return current()
    },
    [loadResults],
  )

  const statusFailed = useCallback((error: unknown, { generation }: StatusAsked): void => {
    console.error('Status poll failed:', error)
    if (!mounted.current || generation !== pollGeneration.current) return
    setStatusError(error instanceof Error ? error.message : 'Could not connect to the server')
  }, [])

  const restartPolling = useCallback(() => restartStatus(), [])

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
    void loadConfig()
    void loadResults()
    const stopStatus = subscribeStatus<StatusAsked>({
      asking: () => ({
        generation: ++pollGeneration.current,
        changesBefore: changesSent.current,
        changing: changesPending.current > 0,
      }),
      take: takeStatus,
      failed: statusFailed,
    })
    return () => {
      mounted.current = false
      pollGeneration.current += 1
      stopStatus()
    }
  }, [loadConfig, loadResults, takeStatus, statusFailed])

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

  /**
   * Shown at once. If the server made the change to the very revision shown, the new revision is adopted without a
   * read; otherwise the results are read again. A refused change is taken back.
   */
  const changeResults = useCallback(
    async <T extends ResultsMutation>(
      patch: (results: ResultItem[]) => ResultItem[],
      send: () => Promise<T>,
    ): Promise<T> => {
      const previous = shownResults.current
      const patched = patch(previous)
      if (patched !== previous) showResults(patched)
      const request = resultsRequest.current
      changesSent.current += 1
      changesPending.current += 1
      try {
        const answer = await send()
        if (!mounted.current) return answer
        const inStep =
          !scanWasRunning.current &&
          request === resultsRequest.current &&
          pendingResults.current === null &&
          answer.previous_results_revision === lastLoadedRevision.current
        if (inStep) takeRevision(answer.results_revision)
        else void loadResults()
        return answer
      } catch (error) {
        if (mounted.current) {
          if (shownResults.current === patched) showResults(previous)
          else void loadResults()
        }
        throw error
      } finally {
        changesPending.current -= 1
      }
    },
    [loadResults, showResults, takeRevision],
  )

  const { cancelled } = status
  const dismissScan = useCallback(() => {
    setScanCompleted(null)
    setScanCancelledDismissed(cancelled)
  }, [cancelled])

  const applySavedConfig = useCallback((saved: Config) => {
    downloadSpace.invalidate()
    setDateTimeFormat(saved.datetime_format)
    setConfig(saved)
  }, [])

  const clearResults = useCallback(() => {
    resultsRequest.current += 1
    takeRevision(undefined)
    showResults([])
    setLastRun(null)
    setStatus(previous => ({
      ...INITIAL_STATUS,
      next_check: previous.next_check,
      webhook_scan: previous.webhook_scan,
    }))
    setResultsError('')
    setScanCompleted(null)
  }, [showResults, takeRevision])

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
    changeResults,
    restartPolling,
    startScan,
    dismissScan,
    applySavedConfig,
    clearResults,
  }
}
