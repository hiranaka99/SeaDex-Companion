import { ApiStatusError, fetchWithTimeout, httpStatus } from './http.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import type { InstanceTags, OutOfScopeItem } from './library.js'
import type { ArrInstance } from '../shared/arr-instances.js'
import type { Config, JsonObject, LocalItem, ResultItem } from './types.js'

/** The most titles one series or movie editor write names; a longer list goes in several writes. */
export const ARR_EDIT_BATCH = 500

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
