export interface FileSummary {
  total_bytes: number | null
  file_count: number
  unnamed?: true
}

export type ListedFile = { name: string; length: number }

export interface CompleteFiles {
  files: ListedFile[]
}

export interface SummarizedFiles extends FileSummary {
  scope_files?: ListedFile[]
}

export type AnyFiles = CompleteFiles | SummarizedFiles

export interface TorrentFiles extends CompleteFiles {
  hash: string
  /** Listed only for a release of several torrents. */
  episodes?: number[]
}

export interface TorrentSummary extends SummarizedFiles {
  hash: string
}

export type AnyTorrent = TorrentFiles | TorrentSummary

export const validBytes = (size: unknown): size is number =>
  typeof size === 'number' && Number.isSafeInteger(size) && size >= 0

export function summarizeFiles(files: readonly ListedFile[]): FileSummary {
  return {
    total_bytes: files.every(file => validBytes(file.length))
      ? files.reduce((sum, file) => sum + file.length, 0)
      : null,
    file_count: files.length,
    ...(files.some(file => !file.name) ? { unnamed: true as const } : {}),
  }
}

export function fileSummary(list: AnyFiles): FileSummary {
  if ('files' in list) return summarizeFiles(list.files)
  const { total_bytes, file_count, unnamed } = list
  return { total_bytes, file_count, ...(unnamed ? { unnamed } : {}) }
}

export function totalBytes(lists: readonly AnyFiles[]): number | null {
  let sum = 0
  for (const list of lists) {
    const total = fileSummary(list).total_bytes
    if (total === null) return null
    sum += total
  }
  return sum
}

export function namedFiles(list: AnyFiles): readonly ListedFile[] {
  return 'files' in list ? list.files : list.scope_files || []
}

export const namesEveryFile = (list: AnyFiles): boolean =>
  'files' in list || (list.scope_files?.length ?? 0) === list.file_count
