import { isCancelable, type CancelableDownload, type DownloadProgress } from './download-contracts.js'
import type { ResultItem } from './contracts.js'
import { resultFinder, rowKey, seasonTag } from './ids.js'
import { byTitleSeasonPart } from './library-order.js'

export type AssociatedTitle = Pick<ResultItem, 'key' | 'title' | 'season'>

export function cancelableDownloads(
  views: Iterable<DownloadProgress>,
  results: readonly AssociatedTitle[],
): CancelableDownload[] {
  const resultOf = resultFinder(results)
  const items: CancelableDownload[] = []
  for (const view of views) {
    if (!isCancelable(view)) continue
    const titles = new Map<string, string>()
    for (const ref of view.associations) {
      const result = resultOf(ref.key)
      if (result)
        titles.set(
          rowKey({ ...ref, key: result.key }),
          `${result.title || result.key}${result.season ? ` ${seasonTag(result.season)}` : ''}`,
        )
    }
    items.push({
      record_id: view.record_id,
      protocol: view.protocol,
      client: view.client,
      native_id: view.native_id,
      phase: view.phase,
      title: view.title,
      season: view.season,
      part: view.part,
      release_group: view.release_group,
      category: view.category,
      associations: titles.size ? [...titles.values()] : view.labels,
      size: view.size,
      capabilities: view.capabilities,
    })
  }
  return items.sort(byTitleSeasonPart)
}
