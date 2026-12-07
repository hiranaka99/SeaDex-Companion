// File summaries: each listed torrent's and private source's whole byte total and file count. The results the browser
// reads carry them (`server/results-view.ts`); results saved and kept by the server do not. The shared estimators read
// sizes and counts from a file list's summary, and file names and sizes only for the files of a release's season scope,
// so a release can leave its other files out and still estimate, plan and identify exactly as with every file listed.

/** What a file list holds as a whole. */
export interface FileSummary {
  /** Every file's bytes together; null when a file has no name or no valid size, so the total is not known. */
  total_bytes: number | null
  file_count: number
}

export type ListedFile = { name: string; length: number }

/** A torrent's or private source's file list, with its summary when one was worked out. */
export interface SummarizedFiles {
  /** Every file, or, with a summary, possibly only the files of the release's season scope. */
  files: ListedFile[]
  total_bytes?: number | null
  file_count?: number
}

const validFile = (file: ListedFile): boolean =>
  Boolean(file.name) && Number.isSafeInteger(file.length) && file.length >= 0

/** The summary of a complete file list. */
export function summarizeFiles(files: readonly ListedFile[]): FileSummary {
  return {
    total_bytes: files.every(validFile) ? files.reduce((sum, file) => sum + file.length, 0) : null,
    file_count: files.length,
  }
}

/**
 * The whole file list's summary: the one it carries, or, where it carries none, its files' own, which are then every
 * file it has.
 */
export function fileSummary(listing: SummarizedFiles): FileSummary {
  return listing.file_count === undefined || listing.total_bytes === undefined
    ? summarizeFiles(listing.files)
    : { total_bytes: listing.total_bytes, file_count: listing.file_count }
}
