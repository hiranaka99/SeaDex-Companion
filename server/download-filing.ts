import {
  arrInstances,
  downloadCategory,
  findArrInstance,
  instanceCategory,
  instanceCategoryOf,
  instanceIdOf,
  keyInstance,
  sourceNameOf,
} from '../shared/arr-instances.js'
import type { DownloadProtocol } from '../shared/download-contracts.js'
import { downloadRows, type OwnedDownloadRecord } from './download-store.js'
import type { Config, ResultItem } from './types.js'

/** The library instance a download was sent for, and the category it is filed under in its client. */
export interface Filing {
  protocol: DownloadProtocol
  instanceId: string
  category: string
  /** Undefined when no instance in the settings imports it. */
  name?: string
}

export const rowFiling = (config: Config, result: ResultItem, protocol: DownloadProtocol): Filing => ({
  protocol,
  instanceId: instanceIdOf(result),
  category: downloadCategory(config, result, protocol),
  name: sourceNameOf(result),
})

/**
 * A record from before library targets were stored names its instance only in its result keys, if at all, and one from
 * the oldest ledger has no category. Such a record belongs to a primary instance, as there were no others.
 */
export function recordFiling(config: Config, record: OwnedDownloadRecord, asking: ResultItem): Filing {
  const { protocol, library } = record
  const home = keyInstance(library?.[0]?.key ?? downloadRows(record.id)[0]?.key ?? '')
  const instanceId = home?.instanceId ?? instanceIdOf({ arr: asking.arr })
  const arr = home?.arr ?? asking.arr
  const category = record.category || (library ? '' : instanceCategoryOf(findArrInstance(config, instanceId), protocol))
  // One whose key is missing, as after a lost encryption key, is still in the settings.
  const instances = arrInstances(config).filter(({ url }) => url)
  const importing =
    instances.find(instance => instance.id === instanceId) ??
    instances.find(instance => instance.arr === arr && instanceCategory(instance, protocol) === category)
  return { protocol, instanceId, category, ...(importing ? { name: importing.name } : {}) }
}

export function instanceImports(
  config: Config,
  libraryKey: string,
  { protocol, instanceId, category }: Pick<Filing, 'protocol' | 'instanceId' | 'category'>,
): boolean {
  const id = keyInstance(libraryKey)?.instanceId
  const instance = id && findArrInstance(config, id)
  return id === instanceId || Boolean(instance && instanceCategory(instance, protocol) === category)
}

export const importsFiling = (config: Config, result: ResultItem, filing: Filing): boolean =>
  instanceIdOf(result) === filing.instanceId || downloadCategory(config, result, filing.protocol) === filing.category
