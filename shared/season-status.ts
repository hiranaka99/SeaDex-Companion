// How the library describes a season (GLOSSARY.md: Season status). Readers ask this module instead of reading a
// season result's stored `status` and `upgrade_available`.
import type { ResultItem } from './contracts.js'
import { upgradeAvailable } from './download-plan.js'
import { isUnmatched, type SeasonPartsSource } from './season-parts.js'

/** A season's status as scan history records it. */
export type SeasonHistoryStatus = 'upgrade' | 'best' | 'partial' | 'missing' | 'review'

/**
 * A season's status in scan history: its kind, except that a season with an upgrade available counts as `upgrade`,
 * and a season whose match is unconfirmed as `review`.
 */
export function seasonHistoryStatus(
  season: Pick<ResultItem, 'status' | 'upgrade_available'> & Pick<SeasonPartsSource, 'match_status' | 'anilist_id'>,
): SeasonHistoryStatus {
  if (isUnmatched(season)) return 'review'
  if (upgradeAvailable(season)) return 'upgrade'
  return season.status === 'uncovered' ? 'missing' : season.status
}

const SAVED_HISTORY_STATUSES: Record<string, SeasonHistoryStatus> = {
  upgrade: 'upgrade',
  best: 'best',
  partial: 'partial',
  missing: 'missing',
  uncovered: 'missing',
  review: 'review',
}

/** A status string saved in scan history, read by the same rule: `uncovered`, saved by older scans, is `missing`. */
export const savedHistoryStatus = (saved: string): SeasonHistoryStatus | undefined => SAVED_HISTORY_STATUSES[saved]
