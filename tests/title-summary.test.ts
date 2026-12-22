import assert from 'node:assert/strict'
import { test } from 'node:test'
import { titleSummary } from '../frontend/src/title-summary.js'
import { groupResults } from '../frontend/src/utils.js'
import type { Release } from '../shared/contracts.js'
import { librarySeason, type SeasonFields } from './support/results.js'

const release: Release = {
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1000,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
}
const upgradable = (season: number, fields: SeasonFields = {}) =>
  librarySeason({
    key: `Sonarr:1:${season}`,
    group_id: 1,
    arr: 'Sonarr',
    title: 'Example',
    season,
    status: 'upgrade',
    match_status: 'matched',
    releases: [release],
    ...fields,
  })
const bestOwned = (season: number, fields: SeasonFields = {}) =>
  upgradable(season, {
    status: 'best',
    local_size: 1000,
    parts: [{ settled: true, holders: ['Group A'] }],
    ...fields,
  })
const factsOf = (...seasons: ReturnType<typeof librarySeason>[]) => titleSummary(groupResults(seasons)[0]).facts

test('the episodes a title is missing are counted in words that follow their number', () => {
  const upgradeMissing = (missing: number) => factsOf(upgradable(1), bestOwned(2, { missing_episode_count: missing }))
  assert.equal(upgradeMissing(1), '1 episode missing · 1 with missing episodes')
  assert.equal(upgradeMissing(2), '2 episodes missing · 1 with missing episodes')

  const onlyMissing = (missing: number) => factsOf(bestOwned(1, { missing_episode_count: missing }), bestOwned(2))
  assert.equal(onlyMissing(1), '1 episode missing · 1 best owned')
  assert.equal(onlyMissing(2), '2 episodes missing · 1 best owned')
})
