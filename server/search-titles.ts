// Search titles for Prowlarr, cleaned with Sonarr's GetCleanSceneTitle rules as Sonarr cleans the titles of
// its anime searches. Which of them are searched, in which order and with which other terms is decided by
// the searches themselves: the tracker search in `private-sources.ts` and the query ladder in
// `usenet-search-terms.ts`.

import type { ResultItem } from './types.js'
import { anilistRuntime } from './anilist.js'
import { seasonAnilistIds } from '../shared/season-parts.js'

/**
 * Sonarr's GetCleanSceneTitle, with spaces where Sonarr writes `+`: a leading "The" is dropped, `&` becomes
 * "and", apostrophes, periods and similar marks are deleted (so "Hero's" stays one word), every other
 * non-word character separates words, and accents are removed.
 */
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

/** What a season result must say for its AniList titles to be found: its own entry and its season's entries. */
type AniListSeason = Pick<ResultItem, 'anilist_id'> & Parameters<typeof seasonAnilistIds>[0]

/**
 * Romaji and English titles AniList gave the season's entries (`seasonAnilistIds`), or its own entry when it has
 * none, from the scan's in-memory metadata cache.
 */
function aniListTitles(result: AniListSeason): string[] {
  const entries = seasonAnilistIds(result)
  const ids = entries.length ? entries : result.anilist_id ? [result.anilist_id] : []
  if (!ids.length) return []
  return anilistRuntime().cachedTitles(ids)
}

/**
 * Every title a release may be searched under, cleaned and without duplicates: the library title, Sonarr's
 * scene titles for the season, then AniList's romaji and English titles. Callers bound how many they search.
 */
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
