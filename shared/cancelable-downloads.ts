import { isCancelable, type CancelableDownload, type DownloadProgress } from './download-contracts.js'
import type { ResultItem } from './contracts.js'
import { rowKey, seasonTag } from './ids.js'
import { byTitleSeasonPart } from './library-order.js'

/** The parts of a library result that name a cancellation row's associations: its key, title and season. */
export type AssociatedTitle = Pick<ResultItem, 'key' | 'title' | 'season'>

/**
 * The downloads Bulk cancel lists, as the server answers it and as the dialog shows it before that answer lands:
 * only cancelable ones, each named by the library titles it is associated with (else its labels), by title.
 */
export function cancelableDownloads(
  views: Iterable<DownloadProgress>,
  results: readonly AssociatedTitle[],
): CancelableDownload[] {
  const byKey = new Map(results.map(result => [result.key, result]))
  const items: CancelableDownload[] = []
  for (const view of views) {
    if (!isCancelable(view)) continue
    const titles = new Map<string, string>()
    for (const ref of view.associations) {
      const result = byKey.get(ref.key)
      if (result)
        titles.set(rowKey(ref), `${result.title || result.key}${result.season ? ` ${seasonTag(result.season)}` : ''}`)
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
