import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { ResultItem } from '../shared/contracts.js'
import { savedHistoryStatus, seasonHistoryStatus } from '../shared/season-status.js'
import { resultItem } from './support/results.js'

/** What the library says of a season, read from its result. */
const season = (fields: Partial<ResultItem>): ResultItem =>
  resultItem({ key: 'k', title: 'Show', season: 2, anilist_id: 1, ...fields })

describe('a season', () => {
  const rows: Array<[string, Partial<ResultItem>, { historyStatus: string }]> = [
    ['best owned', { status: 'best' }, { historyStatus: 'best' }],
    ['with an upgrade', { status: 'upgrade' }, { historyStatus: 'upgrade' }],
    ['partially on SeaDex', { status: 'partial' }, { historyStatus: 'partial' }],
    [
      'partially on SeaDex with an upgrade',
      { status: 'partial', upgrade_available: true },
      { historyStatus: 'upgrade' },
    ],
    ['not listed on SeaDex', { status: 'missing' }, { historyStatus: 'missing' }],
    ['listed with no releases', { status: 'uncovered' }, { historyStatus: 'missing' }],
    ['unmatched', { status: 'missing', match_status: 'unmatched' }, { historyStatus: 'review' }],
    ['unmatched, from an old result', { status: 'missing', anilist_id: null }, { historyStatus: 'review' }],
  ]
  for (const [name, fields, expected] of rows)
    test(name, () => assert.deepEqual({ historyStatus: seasonHistoryStatus(season(fields)) }, expected))
})

describe('a status saved in scan history', () => {
  const rows: Array<[string, string | undefined]> = [
    ['upgrade', 'upgrade'],
    ['best', 'best'],
    ['partial', 'partial'],
    ['missing', 'missing'],
    ['uncovered', 'missing'],
    ['review', 'review'],
    ['unknown', undefined],
  ]
  for (const [saved, expected] of rows) test(saved, () => assert.equal(savedHistoryStatus(saved), expected))
})
