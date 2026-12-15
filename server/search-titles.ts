import type { ResultItem } from './types.js'
import { anilistRuntime } from './anilist.js'
import { seasonAnilistIds } from '../shared/season-parts.js'

export function cleanSearchTitle(title: string): string {
  return title
    .replace(/^the\s/i, '')
    .replace(/&/g, 'and')
    .replace(/['.`´‘’]/g, '')
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
}

type AniListSeason = Pick<ResultItem, 'anilist_id'> & Parameters<typeof seasonAnilistIds>[0]

function aniListTitles(result: AniListSeason): string[] {
  const entries = seasonAnilistIds(result)
  const ids = entries.length ? entries : result.anilist_id ? [result.anilist_id] : []
  if (!ids.length) return []
  return anilistRuntime().cachedTitles(ids)
}

export function searchTitles(
  result: (Pick<ResultItem, 'title' | 'search_titles'> & AniListSeason) | undefined,
): string[] {
  if (!result) return []
  const seen = new Set<string>()
  const titles: string[] = []
  for (const title of [result.title, ...(result.search_titles || []), ...aniListTitles(result)]) {
    const clean = cleanSearchTitle(title || '')
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) continue
    seen.add(key)
    titles.push(clean)
  }
  return titles
}
