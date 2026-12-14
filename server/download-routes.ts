import { readOnlyConfig } from './config.js'
import { currentGeneration } from './config-generation.js'
import { downloadClients } from './download-clients.js'
import { downloadJobs } from './download-jobs.js'
import { downloadSpace } from './download-space.js'
import { consumePlan, type StoredPlan } from './download-plans.js'
import { buildDownloadPlan, parseSelections } from './download-preflight.js'
import { cancelRecords, controlRecord, listCancelable, progressSnapshot } from './download-progress.js'
import { acceptDownloadPlan, receiptFromJob, type AcknowledgeFlags } from './download-submit.js'
import { currentResults } from './current-results.js'
import { HttpError } from './http-error.js'
import { readJson, sendJson } from './http-response.js'
import { log } from './logging.js'
import { route, type Route } from './router.js'
import { usenetAvailability } from './usenet-copies.js'
import { prowlarrIndexerUsage } from './usenet-search.js'
import { usenetSearchStatus } from './usenet-prefetch.js'
import { privateSearchSettings, prowlarrCoverage, prowlarrSettings } from './prowlarr.js'
import type { DownloadSelection, ReviewKind } from '../shared/download-contracts.js'
import { errorMessage } from '../shared/errors.js'
import { sendReadiness } from '../shared/send-routes.js'
import { asRecord } from '../shared/guards.js'
import type { JsonObject } from './types.js'

/** Where each kind of review is confirmed, named when a plan is sent to the other route. */
const WRONG_ROUTE: Record<ReviewKind, string> = {
  single: 'Use the single download endpoint for a single review',
  bulk: 'Use the download job endpoint for bulk reviews',
}

/** Retrieves and burns the reviewed plan a submission names, which must come from a review of this route's kind. */
function readPlan(body: JsonObject, kind: ReviewKind): StoredPlan {
  const planId = typeof body.plan_id === 'string' ? body.plan_id.trim() : ''
  if (!planId) throw new HttpError(400, 'A review plan_id is required', { ok: false })
  const plan = consumePlan(planId)
  if (!plan)
    throw new HttpError(410, 'This review has expired or was already used. Re-run the review before submitting.', {
      ok: false,
    })
  if (plan.kind !== kind) throw new HttpError(400, WRONG_ROUTE[plan.kind], { ok: false })
  return plan
}

/**
 * The kind of review a request names. A tab still running an older version of the page sends none, and
 * guessing it from the number of selections is what this field replaced.
 */
function reviewKind(value: unknown): ReviewKind {
  if (value === 'single' || value === 'bulk') return value
  throw new HttpError(400, 'Reload the page: this review came from an older version of SeaDex Companion.')
}

/** Rows an availability request names for a Prowlarr search, a check or its cancellation; none when left out. */
function rowList(value: unknown): DownloadSelection[] {
  return Array.isArray(value) && value.length ? parseSelections(value) : []
}

function acknowledgeFlags(body: JsonObject): AcknowledgeFlags {
  const acknowledge = asRecord(body.acknowledge)
  return { whole_source: acknowledge.whole_source === true, disk_space: acknowledge.disk_space === true }
}

// Submissions and cancellations change the same clients and ledger, so only one runs at a time.
let operationRunning = false

function requireIdle(message: string): void {
  if (operationRunning || downloadJobs.active()) throw new HttpError(409, message, { ok: false })
}

/** Claims the single operation slot and returns the function that frees it. */
function claimOperation(message: string): () => void {
  requireIdle(message)
  operationRunning = true
  return () => {
    operationRunning = false
  }
}

/** A download client that fails is a bad gateway; deliberate refusals keep their own status. */
async function throughClient<Result>(work: () => Promise<Result>): Promise<Result> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(502, errorMessage(error), { ok: false })
  }
}

const NO_JOB = { id: null, finished: true, pending: [], added: [], failures: [], existing: [], targets: [] }

/** The latest download job as the job endpoint answers it, finished and empty when there is none. */
export const latestDownloadJob = () => ({ ok: true, ...(downloadJobs.get() || NO_JOB) })

function sendJob(id: string | undefined): Route['handle'] {
  return ({ response }) => {
    if (!id) return sendJson(response, 200, latestDownloadJob())
    const job = downloadJobs.get(id)
    if (!job) throw new HttpError(404, 'Download job not found')
    sendJson(response, 200, { ok: true, ...job })
  }
}

export const downloadRoutes: Route[] = [
  route('POST', '/api/download_bulk/preflight', async ({ request, response }) => {
    const body = await readJson(request)
    const kind = reviewKind(body.review)
    const config = readOnlyConfig()
    const { review } = await buildDownloadPlan(config, parseSelections(body.selections), {
      results: currentResults().results,
      clients: downloadClients(config),
      refresh: body.refresh === true,
      kind,
    })
    sendJson(response, 200, review)
  }),
  route('POST', '/api/usenet/availability', async ({ request, response }) => {
    const body = await readJson(request)
    const selections = parseSelections(body.selections)
    const config = readOnlyConfig()
    const results = await usenetAvailability(config, selections, currentResults().results, {
      refresh: body.refresh === true,
      search: rowList(body.search),
      verify: rowList(body.verify),
      cancelVerify: rowList(body.cancel_verify),
    })
    sendJson(response, 200, {
      ok: true,
      config_generation: currentGeneration(),
      providers_enabled: { animetosho: config.animetosho_enabled, amenzb: config.amenzb_enabled },
      prowlarr_configured: privateSearchSettings(config) !== null,
      sabnzbd_configured: sendReadiness(config).sabnzbd,
      results,
      ...(prowlarrSettings(config) ? { prowlarr_usage: prowlarrIndexerUsage(config) } : {}),
    })
  }),
  // One reviewed release, answered once every source it needs has settled.
  route('POST', '/api/download', async ({ request, response }) => {
    const busy = 'Another download operation is already running'
    requireIdle(busy)
    const body = await readJson(request)
    // The slot is claimed before the plan is burned, so a send refused as busy leaves its review usable.
    const release = claimOperation(busy)
    try {
      const plan = readPlan(body, 'single')
      const config = readOnlyConfig()
      const { job, completion } = await acceptDownloadPlan(
        config,
        plan,
        acknowledgeFlags(body),
        currentResults().results,
        downloadClients(config),
      )
      await completion
      const settled = downloadJobs.get(job.id)
      const receipt = settled
        ? receiptFromJob(settled)
        : { error: 'The submission did not settle; check the download client before retrying.' }
      // An unsettled or partly failed send is a bad gateway that still carries the receipt for the browser.
      if ('error' in receipt) throw new HttpError(502, String(receipt.error), { ok: false, ...receipt })
      sendJson(response, 200, receipt)
    } finally {
      release()
    }
  }),
  // A reviewed batch, accepted as a job the browser then follows.
  route('POST', '/api/download-jobs', async ({ request, response }) => {
    const busy = 'Another bulk operation is already running'
    requireIdle(busy)
    const body = await readJson(request)
    const release = claimOperation(busy)
    try {
      const plan = readPlan(body, 'bulk')
      const config = readOnlyConfig()
      const { job, completion } = await acceptDownloadPlan(
        config,
        plan,
        acknowledgeFlags(body),
        currentResults().results,
        downloadClients(config),
      )
      // The job holds the operation slot until every unit has settled.
      void completion
        .then(
          result =>
            log(
              'INFO',
              `Bulk download job ${job.id} settled: ${result.count}/${result.rows.length} release(s) ready, ${result.failures.length} failure(s)`,
            ),
          (error: unknown) => log('ERROR', `Bulk download job ${job.id} crashed: ${errorMessage(error)}`),
        )
        .finally(release)
      sendJson(response, 202, { ok: true, job_id: job.id })
    } catch (error) {
      release()
      throw error
    }
  }),
  // What Prowlarr's indexers can find, so private-tracker downloads are only offered where they can work.
  route('GET', '/api/prowlarr/coverage', async ({ url, response }) => {
    const settings = prowlarrSettings(readOnlyConfig())
    if (!settings) return sendJson(response, 200, { ok: true, coverage: { trackers: [], usenet: false } })
    const trackers = (url.searchParams.get('trackers') || '')
      .split(',')
      .map(tracker => tracker.trim())
      .filter(Boolean)
      .slice(0, 50)
    try {
      sendJson(response, 200, { ok: true, coverage: await prowlarrCoverage(settings, trackers) })
    } catch (error) {
      throw new HttpError(502, errorMessage(error), { ok: false })
    }
  }),
  // What a background search of the current results would cost, and what the latest sweep found. Never waits for Prowlarr.
  route('GET', '/api/prowlarr/search-status', async ({ response }) =>
    sendJson(response, 200, { ok: true, status: usenetSearchStatus(readOnlyConfig(), currentResults().results) }),
  ),
  route('GET', '/api/download_bulk/status', sendJob(undefined)),
  route('GET', '/api/download-jobs', sendJob(undefined)),
  route('GET', '/api/download-jobs/latest', sendJob(undefined)),
  route('GET', /^\/api\/download-jobs\/([^/]+)$/, context => sendJob(context.params[0])(context)),
  // Every open tab polls this; concurrent and back-to-back polls share one read of the clients.
  route('GET', '/api/downloads', async ({ response }) => {
    const config = readOnlyConfig()
    sendJson(response, 200, await throughClient(() => progressSnapshot(config, downloadClients(config))))
  }),
  route('GET', '/api/download-space', async ({ response }) => {
    const config = readOnlyConfig()
    sendJson(response, 200, { ok: true, locations: await downloadSpace(config, downloadClients(config)) })
  }),
  route('GET', '/api/downloads/cancelable', async ({ response }) => {
    const config = readOnlyConfig()
    sendJson(response, 200, await throughClient(() => listCancelable(config, downloadClients(config))))
  }),
  route('POST', '/api/downloads/cancel', async ({ request, response }) => {
    const body = await readJson(request)
    const release = claimOperation('A bulk operation is running; wait for it to finish before cancelling')
    try {
      const config = readOnlyConfig()
      sendJson(
        response,
        200,
        await throughClient(() =>
          cancelRecords(config, body.record_ids, body.remove_files === true, downloadClients(config)),
        ),
      )
    } finally {
      release()
    }
  }),
  route('POST', '/api/download_control', async ({ request, response }) => {
    const body = await readJson(request)
    const recordId = typeof body.record_id === 'string' ? body.record_id.trim() : ''
    if (!recordId) throw new HttpError(400, 'A download record id is required', { ok: false })
    let result
    try {
      const config = readOnlyConfig()
      result = await controlRecord(
        config,
        recordId,
        String(body.action || ''),
        body.delete_files === true,
        downloadClients(config),
      )
    } catch (error) {
      if (error instanceof HttpError) throw error
      log('ERROR', `Download control failed: ${errorMessage(error)}`)
      throw new HttpError(502, errorMessage(error), { ok: false })
    }
    sendJson(response, 200, result)
  }),
]
