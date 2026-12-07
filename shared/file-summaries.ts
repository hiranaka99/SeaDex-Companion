// File summaries: each listed torrent's and private source's whole byte total and file count. The library results the
// browser reads (`LibraryResult` in `shared/contracts.ts`, projected by `server/results-view.ts`) carry a summary in
// place of each complete file list, with the names and sizes of the season scope's files alone; results saved and
// kept by the server carry the complete lists. The shared estimators read sizes and counts from a listing's summary,
// and file names and sizes only for the files of a release's season scope, so either listing estimates, plans and
// identifies a release exactly alike.

/** What a file list holds as a whole. */
export interface FileSummary {
  /** Every file's bytes together; null when a file has no name or no valid size, so the total is not known. */
  total_bytes: number | null
  file_count: number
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
   * every file it lists, so no file needs naming.
   */
  scope_files?: ListedFile[]
}

/** A torrent's or private source's files, as either results carry them. */
export type FileListing = CompleteFiles | SummarizedFiles

const validFile = (file: ListedFile): boolean =>
  Boolean(file.name) && Number.isSafeInteger(file.length) && file.length >= 0

/** The summary of a complete file list. */
export function summarizeFiles(files: readonly ListedFile[]): FileSummary {
  return {
    total_bytes: files.every(validFile) ? files.reduce((sum, file) => sum + file.length, 0) : null,
    file_count: files.length,
  }
}

/** The whole file list's summary: the one a summarized listing carries, or that of a complete list. */
export function fileSummary(listing: FileListing): FileSummary {
  return 'files' in listing
    ? summarizeFiles(listing.files)
    : { total_bytes: listing.total_bytes, file_count: listing.file_count }
}

/**
 * The files a listing names: every file of a complete list, or the season scope's files of a summarized one. Only a
 * release's season scope may be looked up in them; its other files are counted and sized by `fileSummary` alone.
 */
export function namedFiles(listing: FileListing): readonly ListedFile[] {
  return 'files' in listing ? listing.files : listing.scope_files || []
}

/** Every file of the listing is named, as a complete list names them. */
export const namesEveryFile = (listing: FileListing): boolean =>
  'files' in listing || (listing.scope_files?.length ?? 0) === listing.file_count
