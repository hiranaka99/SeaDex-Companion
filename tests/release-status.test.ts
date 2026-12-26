import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { PartOutcome, Release, ResultItem } from '../shared/contracts.js'
import { seasonParts } from '../shared/season-parts.js'
import { releaseOverview } from '../frontend/src/release-status.js'
import { seasonStatus } from '../shared/season-status.js'
import { seasonResult } from './support/results.js'

const best: Release = {
  kind: 'best',
  releaseGroup: 'sam',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 200,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
}
const fields: Partial<ResultItem> = {
  key: 'Sonarr:1:1',
  group_id: 1,
  arr: 'Sonarr',
  title: 'Example',
  season: 1,
  match_status: 'matched',
  have: ['sam'],
  local_size: 200,
  best_group: 'sam',
  best_size: 200,
}
const season = seasonResult({
  ...fields,
  status: 'best',
  releases: [{ ...best, ownership: 'named' }],
  parts: [{ settled: true, holders: ['sam'] }],
})

test('missing episodes and uncertain mappings override best group names', () => {
  const incomplete = { ...season, missing_episode_count: 2 }
  assert.equal(seasonStatus(incomplete).precise.kind, 'incomplete')
  assert.equal(releaseOverview([season, incomplete], 'Sonarr').title, 'Your library has missing episodes')
  const unmatched = { ...season, status: 'upgrade' as const, match_status: 'unmatched' as const }
  assert.equal(seasonStatus(unmatched).precise.kind, 'review')
  assert.equal(seasonStatus(unmatched).precise.label, 'Match needs review')
  assert.deepEqual(seasonParts(unmatched), [], 'An unmatched season shows no parts')
  const summary = releaseOverview([unmatched, season], 'Sonarr')
  assert.equal(summary.title, '1 season needs a match review')
  assert.ok(!summary.description.includes('upgradable'), 'Uncertain recommendations are not counted as upgrades')
})

test('summaries use movie terminology and do not claim ownership without release evidence', () => {
  assert.equal(releaseOverview([season], 'Sonarr').title, 'Best release owned')
  const movie = { ...season, arr: 'Radarr' as const, season: 0 }
  assert.equal(
    releaseOverview([movie, { ...movie, key: 'other' }], 'Radarr').title,
    'Best releases owned for all 2 movies',
  )
  assert.equal(seasonStatus({ ...season, releases: [] }).precise.kind, 'partial')
  const missing = { ...season, status: 'missing' as const, releases: [] }
  assert.equal(releaseOverview([missing], 'Sonarr').title, 'No releases found on SeaDex')
})

describe('a season is described by what its parts say', () => {
  const missing = (outcomes: PartOutcome[]) =>
    seasonResult({
      ...fields,
      status: 'missing',
      have: [],
      parts: outcomes.map((outcome, index) => ({ key: `Cour ${index + 1}`, outcome })),
    })
  const cases: { name: string; outcomes: PartOutcome[]; label: string; title: string }[] = [
    {
      name: 'preferences block a part',
      outcomes: ['outside_preferences', 'not_listed'],
      label: 'Outside your preferences',
      title: 'No listed release fits your preferences',
    },
    {
      name: 'every unavailable part is private only',
      outcomes: ['private_only', 'private_only'],
      label: 'No public release',
      title: 'No release on a public tracker',
    },
    {
      name: 'a private-only part beside one outside the preferences',
      outcomes: ['private_only', 'outside_preferences'],
      label: 'Outside your preferences',
      title: 'No listed release fits your preferences',
    },
    {
      name: 'a private-only part beside one SeaDex does not list',
      outcomes: ['private_only', 'not_listed'],
      label: 'Not on SeaDex',
      title: 'No releases found on SeaDex',
    },
  ]
  for (const { name, outcomes, label, title } of cases)
    test(name, () => {
      const result = missing(outcomes)
      assert.equal(seasonStatus(result).precise.label, label)
      assert.equal(releaseOverview([result], 'Sonarr').title, title)
    })

  test('the overview counts each kind of missing season apart', () => {
    const description = releaseOverview(
      [missing(['outside_preferences']), missing(['private_only']), missing(['not_listed']), season],
      'Sonarr',
    ).description
    assert.equal(
      description,
      '1 best owned · 1 not on SeaDex · 1 outside your preferences · 1 without a public release',
    )
  })
})
