import { ApiStatusError, fetchWithTimeout, httpStatus } from './http.js'
import { log } from './logging.js'
import { forEachBounded } from './concurrency.js'
import { errorMessage } from '../shared/errors.js'
import { addToList } from '../shared/maps.js'
import type { InstanceTags, OutOfScopeItem } from './library.js'
import { configuredArrInstances, instanceSourceKey, sourceKeyOf, type ArrInstance } from '../shared/arr-instances.js'
import type { Config, JsonObject, LocalItem, ResultItem } from './types.js'

/** The most titles one series or movie editor write names; a longer list goes in several writes. */
const ARR_EDIT_BATCH = 500

/** Hands `ids` to `write` in batches of at most `ARR_EDIT_BATCH`, one batch after the other, for the editor writes. */
export async function inEditBatches<T>(ids: readonly T[], write: (batch: T[]) => Promise<void>): Promise<void> {
  for (let start = 0; start < ids.length; start += ARR_EDIT_BATCH) await write(ids.slice(start, start + ARR_EDIT_BATCH))
}

/**
 * Sends one write to a Sonarr or Radarr instance with its API key, under the scan's cancellation and the request
 * timeout. A rejection names the instance, the method and the route; an answer without a JSON body reads as `{}`.
 */
export async function arrWrite(
  instance: ArrInstance,
  url: string,
  method: 'POST' | 'PUT',
  body: unknown,
): Promise<JsonObject> {
  const response = await fetchWithTimeout(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': instance.key },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ApiStatusError(
      response,
      `${instance.name} rejected ${method} ${new URL(url).pathname} (${httpStatus(response)})`,
    )
  }
  try {
    return (await response.json()) as JsonObject
  } catch {
    return {}
  }
}

/** What a scan hands every Sonarr and Radarr writer once it commits. */
export interface ArrWriteInput {
  /** Titles loaded by this scan, with the tags they carry. */
  items: LocalItem[]
  /** Titles the library scope leaves out; a status tag on them is stale. */
  outOfScope: OutOfScopeItem[]
  /** The committed results, with the ignore rules applied. */
  results: ResultItem[]
  sourceErrors: Record<string, string>
  /** The tags the scan already read, by instance ID; an instance missing here has its tags read. */
  tags?: Record<string, InstanceTags>
}

/**
 * Runs `write` for every configured instance whose scan did not fail, with the titles this scan loaded from it and the
 * scan's season results by library title. Instances are written at the same time, each catching its own failure and
 * logging it as one WARNING, "`what` could not be written to" the instance; a cancelled scan is passed on once every
 * instance has settled.
 */
export async function forEachArrInstance(
  input: ArrWriteInput,
  config: Config,
  what: string,
  write: (instance: ArrInstance, items: LocalItem[], seasonsByTitle: Map<string, ResultItem[]>) => Promise<void>,
): Promise<void> {
  const seasonsByTitle = new Map<string, ResultItem[]>()
  for (const result of input.results) if (result.library_key) addToList(seasonsByTitle, result.library_key, result)
  const instances = configuredArrInstances(config)
  await forEachBounded(instances, instances.length, async instance => {
    if (input.sourceErrors[instance.name]) return
    const items = input.items.filter(item => sourceKeyOf(item) === instanceSourceKey(instance))
    try {
      await write(instance, items, seasonsByTitle)
    } catch (error) {
      if (isAbort(error)) throw error
      log('WARNING', `${what} could not be written to ${instance.name}: ${errorMessage(error)}`)
    }
  })
}

/** Whether `error` is the scan's cancellation, which a writer passes on rather than logs. */
export const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === 'AbortError'

/** One kind of write the post-scan step makes to Sonarr and Radarr. */
export interface ArrWriter {
  /** What the writer writes, as its log lines name it: "Status tags". */
  name: string
  /** Writes to every instance; does nothing when its setting is off. */
  write: (config: Config, input: ArrWriteInput) => Promise<unknown>
}

/**
 * The post-scan **Sonarr and Radarr writes** step: runs `writers` one after the other, in the order given, so no write
 * of one overlaps a write of another (a writer may send back a whole title as it just read it). Each writer's failure
 * is logged and the next still runs; once `signal` aborts, the writer cut off and every one not started yet are logged
 * as cancelled and nothing more is written. Never rejects, so the scan never fails because of it.
 */
export async function runArrWriters(
  writers: readonly ArrWriter[],
  config: Config,
  input: ArrWriteInput,
  signal: AbortSignal,
): Promise<void> {
  for (const writer of writers) {
    if (signal.aborted) {
      log('WARNING', `${writer.name} were cancelled`)
      continue
    }
    try {
      await writer.write(config, input)
    } catch (error) {
      log(
        'WARNING',
        `${writer.name} ${signal.aborted ? 'were cancelled' : `could not be written: ${errorMessage(error)}`}`,
      )
    }
  }
}
