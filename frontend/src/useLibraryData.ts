import { useCallback, useEffect, useRef, useState } from 'react'
import * as api from './api'
import { observeActiveDownloadJob } from './bulk-job-store'
import { observeActiveDownloads } from './download-store'
import { downloadSpace } from './download-space'
import { setDateTimeFormat } from './datetime'
import { titleFiles } from './title-files'
import { keepUnchangedStatus, publishStatusUpdatedAt, statusPoll } from './status-poll'
import type { VisiblePoll } from './visible-poll'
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

/**
 * A running scan publishes results after every title. The whole list is reloaded this often at most,
 * and once more when the scan ends; reloading it for every title would download the library hundreds of times.
 */
const SCAN_RESULTS_REFRESH_MS = 10_000

/** What a status read notes as it begins: its generation, and the result changes sent by then. */
interface StatusAsked {
  generation: number
  changesBefore: number
  changing: boolean
}

/** Shows a change to the results at once and makes it on the server: `changeResults` of `useLibraryData`. */
export type ChangeResults = <T extends ResultsMutation>(
  patch: (results: ResultItem[]) => ResultItem[],
  send: () => Promise<T>,
) => Promise<T>

/**
 * Server state the whole app reads: scan status (from the server's event stream, polled while it is not connected),
 * scan results (reloaded when their revision changes) and configuration. All three are asked for together on mount;
 * the results name their revision, so the first status read does not read them again. Every response is checked
 * against the request that is current when it arrives, so a slow answer never overwrites a newer one.
 *
 * A change the library makes to the results, such as marking release changes reviewed, goes through
 * `changeResults`: it shows at once and takes the revision the server answers with, so neither it nor the
 * next status poll reads the results again.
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
  const poll = useRef<VisiblePoll | null>(null)
  const pollGeneration = useRef(0)
  const resultsRequest = useRef(0)
  /** The results read on its way, which a status poll waits for instead of reading the results again. */
  const pendingResults = useRef<Promise<void> | null>(null)
  const lastLoadedRevision = useRef<string | undefined>(undefined)
  /** The results shown are of `revision`; the title manifests Release details read are kept for it alone. */
  const takeRevision = useCallback((revision: string | undefined) => {
    lastLoadedRevision.current = revision
    titleFiles.setRevision(revision)
  }, [])
  const lastResultsLoad = useRef(0)
  const scanWasRunning = useRef(false)
  const statusInitialized = useRef(false)
  const lastSeenRun = useRef<string | null>(null)
  /** The results shown, as last set: a change applied at once is undone only while nothing replaced it. */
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

  /**
   * Takes the status one read or status event answered; false once it is no longer the current one. `statusPoll` runs
   * it, so while the event stream is connected each event is taken as it arrives, and otherwise a background tab asks
   * nothing after its first answer and polls at once when shown.
   */
  const takeStatus = useCallback(
    async (polled: Status, { generation, changesBefore, changing }: StatusAsked): Promise<boolean> => {
      const current = () => mounted.current && generation === pollGeneration.current
      const { active_downloads: activeDownloads, active_download_job_id: activeJob, ...next } = polled
      if (!current()) return false
      // The download and bulk-job stores poll for these themselves; kept out of the status, a download changing
      // phase re-renders nothing that reads it.
      observeActiveDownloads(activeDownloads)
      observeActiveDownloadJob(activeJob)
      // The Library's free space is kept for a minute; a download completed or removed reads it again.
      downloadSpace.observeDownloads(activeDownloads)
      const crossedChange = changing || changesSent.current !== changesBefore
      if (next.running || !next.cancelled) setScanCancelledDismissed(false)
      if (next.running || next.error || next.cancelled) setScanCompleted(null)
      const completedSinceLastPoll =
        statusInitialized.current && Boolean(next.last_run) && next.last_run !== lastSeenRun.current
      if ((scanWasRunning.current || completedSinceLastPoll) && !next.running && !next.error && !next.cancelled)
        setScanCompleted(next.last_run || 'just now')
      scanWasRunning.current = next.running
      // A finished scan reads the Library's free space again, whichever browser tab started it.
      if (statusInitialized.current && next.last_run !== lastSeenRun.current) downloadSpace.invalidate()
      lastSeenRun.current = next.last_run
      statusInitialized.current = true
      // A poll that reports nothing new keeps the status shown, so nothing that reads it re-renders.
      setStatus(shown => keepUnchangedStatus(shown, next))
      setStatusError('')
      publishStatusUpdatedAt(new Date())
      // Results still on their way, such as those asked for on mount, may already be of this revision.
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

  /** Takes a failed status read; false once this read is no longer the current one. */
  const statusFailed = useCallback((error: unknown, { generation }: StatusAsked): boolean => {
    console.error('Status poll failed:', error)
    if (!mounted.current || generation !== pollGeneration.current) return false
    setStatusError(error instanceof Error ? error.message : 'Could not connect to the server')
    return true
  }, [])

  /** Drops the pending poll and starts a fresh polling chain right away; while the event stream is connected, nothing. */
  const restartPolling = useCallback(() => poll.current?.restart(), [])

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
    // The results do not wait for the status: they carry their revision, which the status poll compares.
    void loadResults()
    // Each read is a generation of its own, so the answer of one a restart superseded changes nothing.
    const polling = statusPoll<StatusAsked>({
      asking: () => ({
        generation: ++pollGeneration.current,
        changesBefore: changesSent.current,
        changing: changesPending.current > 0,
      }),
      answered: takeStatus,
      failed: statusFailed,
    })
    poll.current = polling
    return () => {
      mounted.current = false
      pollGeneration.current += 1
      polling.stop()
      if (poll.current === polling) poll.current = null
      // The next session, after signing in again, has not been answered yet.
      publishStatusUpdatedAt(null)
    }
  }, [loadConfig, loadResults, takeStatus, statusFailed])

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

  /**
   * Shows a change to the results at once and asks the server to make it. `patch` gives the shown results with the
   * change made, keeping every result it does not touch, and `send` makes the same change on the server. When the
   * server made it to the results shown (its answer's revision before the change is the one they were read at), the
   * revision after becomes theirs, so the next status poll does not read them again. When the results moved in other
   * ways meanwhile (a scan is running, something else changed them, or they were read while the change was on its
   * way), they are read again instead. When the server refuses, the change is taken back (or the results read again
   * if something replaced them since) and the error rejects.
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
    // Saved clients, categories or download mode may name other destinations, so free space is read again.
    downloadSpace.invalidate()
    setDateTimeFormat(saved.datetime_format)
    setConfig(saved)
  }, [])

  /** Empties the shown results after the server cleared its scanned data. */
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
    changeResults,
    restartPolling,
    startScan,
    dismissScan,
    applySavedConfig,
    clearResults,
  }
}
