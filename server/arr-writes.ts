import { ApiStatusError, fetchWithTimeout, httpStatus } from './http.js'
import { log } from './logging.js'
import { forEachBounded } from './concurrency.js'
import { errorMessage } from '../shared/errors.js'
import { addToList } from '../shared/maps.js'
import type { InstanceTags, OutOfScopeItem } from './library.js'
import { configuredArrInstances, instanceSourceKey, sourceKeyOf, type ArrInstance } from '../shared/arr-instances.js'
import type { Config, JsonObject, LocalItem, ResultItem } from './types.js'

const ARR_EDIT_BATCH = 500

export async function inEditBatches<T>(ids: readonly T[], write: (batch: T[]) => Promise<void>): Promise<void> {
  for (let start = 0; start < ids.length; start += ARR_EDIT_BATCH) await write(ids.slice(start, start + ARR_EDIT_BATCH))
}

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

export interface ArrWriteInput {
  items: LocalItem[]
  outOfScope: OutOfScopeItem[]
  results: ResultItem[]
  sourceErrors: Record<string, string>
  tags?: Record<string, InstanceTags>
}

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

export const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === 'AbortError'

export interface ArrWriter {
  name: string
  write: (config: Config, input: ArrWriteInput) => Promise<unknown>
}

/**
 * Writers run one after the other: each may send back a whole title as it just read it, so two must not overlap. Never
 * rejects.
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
