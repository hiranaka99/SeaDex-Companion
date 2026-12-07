// File summaries: each listed torrent's and private source's whole byte total and file count. The library results the
// browser reads (`LibraryResult` in `shared/contracts.ts`, projected by `server/results-view.ts`) carry a summary in
// place of each complete file list, with the names and sizes of the season scope's files alone; results saved and
// kept by the server carry the complete lists. The shared estimators read sizes and counts from a file list's summary,
// and file names and sizes only for the files of a release's season scope, so either shape estimates, plans and
// identifies a release exactly alike.
//
// The shapes of a torrent's files as either results carry them live here: `TorrentFiles` (complete), `TorrentSummary`
// (summarized) and `AnyTorrent` (either), and the same for any file list (`CompleteFiles`, `SummarizedFiles`,
// `AnyFiles`). A private source's summarized shape is `PrivateSourceSummary` beside `PrivateSource` in the contracts.

/** What a file list holds as a whole. */
export interface FileSummary {
  /** Every file's bytes together; null when a file has no valid size, so the total is not known. */
  total_bytes: number | null
  file_count: number
  /** Some file has no name, so a download estimate cannot size the list file by file. Absent when every file has one. */
  unnamed?: true
}

export type ListedFile = { name: string; length: number }

/** A complete file list, as the server keeps a torrent's or private source's. */
export interface CompleteFiles {
  /** Every file. */
  files: ListedFile[]
}

/** A file list as the library results carry it: its summary, and the files of the release's season scope. */
export interface SummarizedFiles extends FileSummary {
  /**
   * The names and sizes of the files of the release's season scope this list holds; absent where the release takes
   * every file it lists, so no file needs naming. A release the library results name in full (one without a title
   * manifest, or whose lists share a path) has every file here.
   */
  scope_files?: ListedFile[]
}

/** A torrent's or private source's files, as either results carry them. */
export type AnyFiles = CompleteFiles | SummarizedFiles

/** A listed torrent with its complete file list, as the server keeps it. */
export interface TorrentFiles extends CompleteFiles {
  hash: string
}

/**
 * A listed torrent as the library results carry it (`server/results-view.ts`): its summary, and the files of the
 * release's season scope alone.
 */
export interface TorrentSummary extends SummarizedFiles {
  hash: string
}

/** A listed torrent as either results carry it. */
export type AnyTorrent = TorrentFiles | TorrentSummary

const validBytes = (length: number): boolean => Number.isSafeInteger(length) && length >= 0

/** The summary of a complete file list. */
export function summarizeFiles(files: readonly ListedFile[]): FileSummary {
  return {
    total_bytes: files.every(file => validBytes(file.length))
      ? files.reduce((sum, file) => sum + file.length, 0)
      : null,
    file_count: files.length,
    ...(files.some(file => !file.name) ? { unnamed: true as const } : {}),
  }
}

/** The whole file list's summary: the one a summarized list carries, or that of a complete list. */
export function fileSummary(list: AnyFiles): FileSummary {
  if ('files' in list) return summarizeFiles(list.files)
  const { total_bytes, file_count, unnamed } = list
  return { total_bytes, file_count, ...(unnamed ? { unnamed } : {}) }
}

/** The bytes of these file lists together; null when any list's total is unknown. */
export function totalBytes(lists: readonly AnyFiles[]): number | null {
  let sum = 0
  for (const list of lists) {
    const total = fileSummary(list).total_bytes
    if (total === null) return null
    sum += total
  }
  return sum
}

/**
 * The files a list names: every file of a complete list, or the season scope's files of a summarized one. Only a
 * release's season scope may be looked up in them; its other files are counted and sized by `fileSummary` alone.
 */
export function namedFiles(list: AnyFiles): readonly ListedFile[] {
  return 'files' in list ? list.files : list.scope_files || []
}

/** Every file of the list is named, as a complete list names them. */
export const namesEveryFile = (list: AnyFiles): boolean =>
  'files' in list || (list.scope_files?.length ?? 0) === list.file_count
