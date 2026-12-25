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

test('an ignored season only partly on SeaDex is told by its ignored upgrade, not as a season to check', () => {
  const partlyListed = (season: number, ignored: boolean, fields: SeasonFields = {}) =>
    upgradable(season, {
      status: 'partial',
      upgrade_available: true,
      excluded: ignored,
      parts: [{ ignored, uncoveredEpisodes: [11, 12] }],
      ...fields,
    })
  const headline = (...seasons: ReturnType<typeof librarySeason>[]) => {
    const { overview, facts, walk } = titleSummary(groupResults(seasons)[0])
    return [overview.title, facts, walk?.label]
  }
  const ignored = partlyListed(1, true)
  assert.match(factsOf(partlyListed(1, false)), /1 partially on SeaDex/)
  assert.deepEqual(headline(ignored), ['Upgrade ignored', '', undefined])
  assert.deepEqual(headline(ignored, bestOwned(2)), ['Best release owned for 1 season', '1 ignored', undefined])

  const needsCheck = 'Some releases still need checking'
  const settledInPart = bestOwned(2, {
    status: 'partial',
    parts: [{ settled: true, holders: ['Group A'], uncoveredEpisodes: [12] }],
  })
  assert.deepEqual(
    headline(ignored, settledInPart),
    [needsCheck, '1 partially on SeaDex · 1 ignored', 'Check season'],
    'Only the season that is not ignored waits for a check',
  )
  const otherCourUncovered = partlyListed(1, false, {
    precise_part_ownership: true,
    parts: [
      { key: 'Cour 1', ignored: true },
      { key: 'Cour 2', settled: true, holders: ['Group A'], uncoveredEpisodes: [12] },
    ],
    releases: [
      { ...release, part: 'Cour 1' },
      { ...release, part: 'Cour 2', ownership: 'named' },
    ],
  })
  assert.deepEqual(headline(otherCourUncovered).slice(0, 2), [needsCheck, '1 partially on SeaDex · 1 ignored'])
})

test('the episodes a title is missing are counted in words that follow their number', () => {
  const upgradeMissing = (missing: number) => factsOf(upgradable(1), bestOwned(2, { missing_episode_count: missing }))
  assert.equal(upgradeMissing(1), '1 episode missing · 1 with missing episodes')
  assert.equal(upgradeMissing(2), '2 episodes missing · 1 with missing episodes')

  const onlyMissing = (missing: number) => factsOf(bestOwned(1, { missing_episode_count: missing }), bestOwned(2))
  assert.equal(onlyMissing(1), '1 episode missing · 1 best owned')
  assert.equal(onlyMissing(2), '2 episodes missing · 1 best owned')
})
