import { createHash } from 'node:crypto'
import { VIDEO_FILE } from '../shared/releases.js'
import { cleanSearchTitle } from './search-titles.js'
import type { SourceFile } from './source-files.js'

export interface SearchQuery {
  q: string
  minSize?: number
  maxSize?: number
}

export interface SearchTerms {
  titles: readonly string[]
  releaseGroup: string
}

export interface Listing {
  title: string
  size: number | null
  files?: number
  grabs?: number
}

export interface SourceFacts {
  group: string
  common: string[]
  total: number
  fileCount: number
}

export const QUERY_LIMIT = 4
export const CANDIDATE_LIMIT = 20
export const PLAUSIBLE_SIZE = [0.97, 1.35] as const
export const STRONG_SIZE = [1.0, 1.25] as const
export const IDEAL_SIZE = 1.08
export const MIN_COVERAGE = 0.6

const WORD_MARKS = /['`´‘’]/g
const EXTRAS_FOLDER = /^(?:extras?|specials?|sps?|ncs?|ncop|nced|bonus|menus?|samples?|scans?|cds?\d*|ost)$/

export function searchTokens(value: string): string[] {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(WORD_MARKS, '')
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

export function commonTokens(files: readonly SourceFile[]): string[] {
  const videos = files
    .map(file => file.name.replace(/\\/g, '/').split('/'))
    .filter(path => VIDEO_FILE.test(path.at(-1)!))
  const extras = (folder: string) => searchTokens(folder).some(token => EXTRAS_FOLDER.test(token))
  const main = videos.filter(path => !path.slice(0, -1).some(extras))
  const names = (main.length ? main : videos).map(path => searchTokens(path.at(-1)!.replace(VIDEO_FILE, '')))
  if (!names.length) return []
  const others = names.slice(1).map(tokens => new Set(tokens))
  return [...new Set(names[0])].filter(token => others.every(tokens => tokens.has(token)))
}

export function orderTitles(titles: readonly string[], common: readonly string[]): string[] {
  const known = new Set(common)
  const seen = new Set<string>()
  const fitting: string[] = []
  const others: string[] = []
  for (const title of titles) {
    const clean = cleanSearchTitle(title)
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) continue
    seen.add(key)
    const tokens = searchTokens(clean)
    if (tokens.length && tokens.every(token => known.has(token))) fitting.push(clean)
    else others.push(clean)
  }
  return [...fitting, ...others]
}

const totalBytes = (files: readonly SourceFile[]): number => files.reduce((sum, file) => sum + file.length, 0)

export function sourceFacts(files: readonly SourceFile[], releaseGroup: string): SourceFacts {
  return { group: releaseGroup, common: commonTokens(files), total: totalBytes(files), fileCount: files.length }
}

/**
 * No query names a category, because Prowlarr drops every result outside it. Without the group in the file names the
 * title alone goes first: such a post is never found by the group.
 */
export function queryLadder(files: readonly SourceFile[], terms: SearchTerms): SearchQuery[] {
  const facts = sourceFacts(files, terms.releaseGroup)
  const titles = orderTitles(terms.titles, facts.common)
  const group = cleanSearchTitle(terms.releaseGroup)
  const sized = (q: string): SearchQuery =>
    facts.total > 0 ? { q, minSize: facts.total * PLAUSIBLE_SIZE[0], maxSize: facts.total * PLAUSIBLE_SIZE[1] } : { q }
  let queries: SearchQuery[]
  if (!titles.length) queries = group ? [sized(group)] : []
  else if (!group) queries = titles.slice(0, QUERY_LIMIT - 1).map(sized)
  else {
    const byGroup = { q: `${group} ${titles[0]}` }
    const byTitle = sized(titles[0])
    const groupTokens = searchTokens(terms.releaseGroup)
    const carried = groupTokens.length > 0 && groupTokens.every(token => facts.common.includes(token))
    queries = [
      ...(carried ? [byGroup, byTitle] : [byTitle, byGroup]),
      ...titles.slice(1, QUERY_LIMIT - 1).map(title => ({ q: `${group} ${title}` })),
    ]
  }
  const seen = new Set<string>()
  return queries.filter(query => {
    const key = query.q.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function groupMatches(group: string, title: string): boolean {
  const wanted = searchTokens(group)
  if (!wanted.length) return false
  const joined = wanted.join('')
  const tokens = searchTokens(title)
  for (let start = 0; start < tokens.length; start++) {
    if (wanted.every((token, offset) => tokens[start + offset] === token)) return true
    let run = ''
    for (const token of tokens.slice(start, start + 3)) {
      run += token
      if (run === joined) return true
    }
  }
  return false
}

export function nameCoverage(common: readonly string[], title: string): number {
  if (!common.length) return 0
  const tokens = new Set(searchTokens(title))
  return common.filter(token => tokens.has(token)).length / common.length
}

function sizeRatio(listing: Listing, facts: SourceFacts): number | null {
  return listing.size !== null && facts.total > 0 ? listing.size / facts.total : null
}

const within = (value: number, [low, high]: readonly [number, number]): boolean => value >= low && value <= high

export function isPlausible(listing: Listing, facts: SourceFacts): boolean {
  const ratio = sizeRatio(listing, facts)
  if (ratio !== null && !within(ratio, PLAUSIBLE_SIZE)) return false
  return groupMatches(facts.group, listing.title) || nameCoverage(facts.common, listing.title) >= MIN_COVERAGE
}

export function isStrong(listing: Listing, facts: SourceFacts): boolean {
  const ratio = sizeRatio(listing, facts)
  return ratio !== null && within(ratio, STRONG_SIZE) && isPlausible(listing, facts)
}

/** The file count never rules a listing out, because packed posts report unrelated counts. */
export function rankCandidates<T extends Listing>(listings: readonly T[], facts: SourceFacts): T[] {
  const ranked = listings.map(listing => {
    const ratio = sizeRatio(listing, facts)
    return {
      listing,
      group: Number(groupMatches(facts.group, listing.title)),
      coverage: nameCoverage(facts.common, listing.title),
      distance: ratio === null ? Number.POSITIVE_INFINITY : Math.abs(ratio - IDEAL_SIZE),
      files: Number(listing.files !== undefined && listing.files >= facts.fileCount),
      grabbed: Number((listing.grabs ?? 0) > 0),
    }
  })
  ranked.sort(
    (left, right) =>
      right.group - left.group ||
      right.coverage - left.coverage ||
      (left.distance === right.distance ? 0 : left.distance - right.distance) ||
      right.files - left.files ||
      right.grabbed - left.grabbed,
  )
  return ranked.map(entry => entry.listing)
}

export function candidateEntryId(indexerId: number, guid: string): string {
  return `${indexerId}-${createHash('sha1').update(guid).digest('hex').slice(0, 20)}`
}
