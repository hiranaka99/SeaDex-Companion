import { createHash } from 'node:crypto'
import { VIDEO_FILE } from '../shared/releases.js'
import { normalizeTorrentPath } from '../shared/download-plan.js'
import type { UsenetProof } from '../shared/usenet-contracts.js'
import { readNzbDocument, type NzbFile } from './newznab-xml.js'

export interface SourceFile {
  name: string
  length: number
}

export const sourceBytes = (files: readonly SourceFile[]): number => files.reduce((sum, file) => sum + file.length, 0)

const baseName = (name: string): string => normalizeTorrentPath(name).split('/').pop() || ''
const fileKey = (name: string, length: number): string => `${baseName(name)}\u0000${length}`

export function filesSourceId(files: SourceFile[]): string {
  const lines = files.map(file => fileKey(file.name, file.length)).sort()
  return `files:${createHash('sha1').update(lines.join('\n')).digest('hex')}`
}

function counts(keys: string[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const key of keys) map.set(key, (map.get(key) || 0) + 1)
  return map
}

export function sameFiles(actual: SourceFile[], expected: SourceFile[]): boolean {
  if (!expected.length || actual.length !== expected.length) return false
  const wanted = counts(expected.map(file => fileKey(file.name, file.length)))
  for (const [key, count] of counts(actual.map(file => fileKey(file.name, file.length))))
    if (wanted.get(key) !== count) return false
  return true
}

export function nzbFiles(bytes: Uint8Array): NzbFile[] {
  const document = readNzbDocument(bytes)
  if (document.kind === 'error') throw new Error('NZB response had the wrong root element')
  return document.files
}

export function nzbHasFiles(files: NzbFile[], expected: SourceFile[]): boolean {
  const videos = expected.filter(file => VIDEO_FILE.test(file.name))
  if (!videos.length) return false
  const available = counts(files.filter(file => file.size !== null).map(file => fileKey(file.name, file.size!)))
  for (const [key, count] of counts(videos.map(file => fileKey(file.name, file.length))))
    if ((available.get(key) || 0) < count) return false
  return true
}

export interface NzbFileMatches {
  files_matched: number
  names_matched: number
  files_expected: number
  sizes_known: boolean
}

export function nzbFileMatches(files: NzbFile[], expected: SourceFile[]): NzbFileMatches {
  const videos = expected.filter(file => VIDEO_FILE.test(file.name))
  const available = counts(files.filter(file => file.size !== null).map(file => fileKey(file.name, file.size!)))
  let matched = 0
  for (const file of videos) {
    const key = fileKey(file.name, file.length)
    const left = available.get(key) || 0
    if (left > 0) {
      matched++
      available.set(key, left - 1)
    }
  }
  const names = counts(files.map(file => baseName(file.name)))
  let named = 0
  for (const file of videos) {
    const left = names.get(baseName(file.name)) || 0
    if (left > 0) {
      named++
      names.set(baseName(file.name), left - 1)
    }
  }
  return {
    files_matched: matched,
    names_matched: named,
    files_expected: videos.length,
    sizes_known: files.some(file => file.size !== null),
  }
}

// Segment bytes divided by listed size: the yEnc overhead. Measured on eight AnimeTosho posts (77 videos): 1.030 to
// 1.032, within 0.18% inside a post. Wider on purpose, as other posters use other line lengths and article sizes.

export const NEAR_EXACT_RATIO = [1.005, 1.06] as const
export const RATIO_SPREAD = 0.005
export const SPREAD_MIN_BYTES = 64 * 1024 * 1024
export const PROBABLE_MIN_FILES = 3
export const PROBABLE_TRIAL_LIMIT = 64
export const SIZE_ONLY_RATIO = [1.005, 1.35] as const

export const NZB_GRADER_VERSION = 3

export interface NzbGrade extends NzbFileMatches {
  proof: UsenetProof
  ratio?: [number, number]
}

const within = (value: number, [low, high]: readonly [number, number]): boolean => value >= low && value <= high

function ratioRange(ratios: Array<number | undefined>): [number, number] | undefined {
  let low = Number.POSITIVE_INFINITY
  let high = Number.NEGATIVE_INFINITY
  for (const ratio of ratios) {
    if (ratio === undefined || !Number.isFinite(ratio)) continue
    low = Math.min(low, ratio)
    high = Math.max(high, ratio)
  }
  return low <= high ? [low, high] : undefined
}

function ratiosByName(files: NzbFile[], videos: SourceFile[]): Array<number | undefined> {
  const pools = new Map<string, NzbFile[]>()
  for (const file of files) {
    const name = baseName(file.name)
    if (!name) continue
    const pool = pools.get(name)
    if (pool) pool.push(file)
    else pools.set(name, [file])
  }
  const partners = videos.map(video => {
    const pool = pools.get(baseName(video.name))
    const index = pool ? pool.findIndex(file => file.size === video.length) : -1
    return index < 0 ? undefined : pool!.splice(index, 1)[0]
  })
  for (const pool of pools.values()) pool.sort((left, right) => right.bytes - left.bytes)
  const largestFirst = videos.map((_, index) => index).sort((left, right) => videos[right].length - videos[left].length)
  for (const index of largestFirst) partners[index] ??= pools.get(baseName(videos[index].name))?.shift()
  return partners.map((file, index) => (file ? file.bytes / videos[index].length : undefined))
}

function nearExact(videos: SourceFile[], ratios: Array<number | undefined>): boolean {
  if (!videos.length || !ratios.every(ratio => ratio !== undefined && within(ratio, NEAR_EXACT_RATIO))) return false
  const large = ratioRange(ratios.filter((_, index) => videos[index].length >= SPREAD_MIN_BYTES))
  return !large || large[1] - large[0] <= RATIO_SPREAD
}

function ratiosBySize(files: NzbFile[], videos: SourceFile[]): number[] | undefined {
  if (videos.length < PROBABLE_MIN_FILES) return undefined
  const sizes = videos.map(video => video.length).sort((left, right) => right - left)
  const smallest = sizes[sizes.length - 1]
  const pool = files
    .map(file => file.bytes)
    .filter(bytes => NEAR_EXACT_RATIO[0] - bytes / smallest <= RATIO_SPREAD)
    .sort((left, right) => right - left)
  let trials = 0
  for (let partner = 0; partner < pool.length && trials < PROBABLE_TRIAL_LIMIT; partner++) {
    const fixed = pool[partner] / sizes[0]
    if (fixed > NEAR_EXACT_RATIO[1] || pool[partner] === pool[partner - 1]) continue
    if (!(fixed >= NEAR_EXACT_RATIO[0])) break
    trials++
    const ratios = [fixed]
    let next = 0
    for (const size of sizes.slice(1)) {
      // Sizes fall, so a file too large for this video is too large for every later one. Taking the largest
      // file that fits therefore never takes one a later video needs.
      while (next < pool.length && (next === partner || pool[next] / size - fixed > RATIO_SPREAD)) next++
      if (next >= pool.length || !(fixed - pool[next] / size <= RATIO_SPREAD)) break
      ratios.push(pool[next++] / size)
    }
    if (ratios.length === sizes.length) return ratios
  }
  return undefined
}

/**
 * The first level that holds. `exact`: names and sizes in the subjects match. `near_exact`: every video name appears,
 * with steady ratios. `probable`: names ignored, one ratio fits every video. `size_only`: only the total fits. Missing
 * articles lower a ratio, which takes an incomplete post out of `near_exact`.
 */
export function gradeNzb(files: NzbFile[], expected: SourceFile[]): NzbGrade {
  const videos = expected.filter(file => VIDEO_FILE.test(file.name))
  const matches = nzbFileMatches(files, expected)
  const grade = (proof: UsenetProof, ratios: Array<number | undefined>): NzbGrade => {
    const ratio = ratioRange(ratios)
    return { proof, ...(ratio ? { ratio } : {}), ...matches }
  }
  const named = ratiosByName(files, videos)
  if (nzbHasFiles(files, expected)) return grade('exact', named)
  if (nearExact(videos, named)) return grade('near_exact', named)
  const sized = ratiosBySize(files, videos)
  if (sized) return grade('probable', sized)
  const total = files.reduce((sum, file) => sum + file.bytes, 0) / expected.reduce((sum, file) => sum + file.length, 0)
  return grade(within(total, SIZE_ONLY_RATIO) ? 'size_only' : 'unverified', [total])
}
