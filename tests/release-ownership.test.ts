import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeResults } from '../server/result-model.js'
import type { Ownership } from '../shared/contracts.js'
import { releaseOwned, releaseOwnership } from '../shared/release-ownership.js'
import { seasonPart } from '../shared/season-parts.js'

/**
 * Results saved before the assessment decided ownership carry the facts the browser read it from. Loading them gives
 * each listed release its ownership and the season its settled parts, by the rule they were read by then.
 */

let hashes = 0
/** A listed release as such results saved it, with a torrent of its own so copies are not taken for each other. */
const listed = (releaseGroup: string, part = '', extra: Record<string, unknown> = {}) => ({
  kind: 'best',
  releaseGroup,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1,
  info_hashes: [String(++hashes % 10).repeat(40)],
  ...(part ? { part } : {}),
  ...extra,
})

const saved = (season: Record<string, unknown>, releases: Record<string, unknown>[]) => {
  const [result] = normalizeResults([{ key: 'k', title: 'Show', status: 'upgrade', ...season, releases }])
  return result
}

const cases: {
  name: string
  season: Record<string, unknown>
  releases: ReturnType<typeof listed>[]
  ownership: Ownership
}[] = [
  {
    name: 'files matching the release byte for byte',
    season: { have: [] },
    releases: [listed('Vault', '', { files_match: true })],
    ownership: 'verified',
  },
  {
    name: 'an older result that only knows the match per group',
    season: { have: ['Vault'], verified_by_part: { '': ['Vault'] } },
    releases: [listed('Vault')],
    ownership: 'verified',
  },
  {
    name: "the group's other release of the part matches",
    season: { have: ['Vault'] },
    releases: [listed('Vault'), listed('Vault', '', { files_match: true })],
    ownership: 'sibling',
  },
  {
    name: "the group's release of another part matching says nothing of this part",
    season: {
      have: ['Vault'],
      precise_part_ownership: true,
      owned_by_part: { 'Cour 1': ['Vault'], 'Cour 2': ['Vault'] },
    },
    releases: [listed('Vault', 'Cour 2'), listed('Vault', 'Cour 1', { files_match: true })],
    ownership: 'named',
  },
  {
    name: "the group's files differ in size",
    season: { have: ['Vault'], mismatched_by_part: { '': ['Vault'] } },
    releases: [listed('Vault')],
    ownership: 'mismatched',
  },
  {
    name: 'a size mismatch in another part says nothing of this part',
    season: {
      have: ['Vault'],
      precise_part_ownership: true,
      owned_by_part: { 'Cour 2': ['Vault'] },
      mismatched_by_part: { 'Cour 1': ['Vault'] },
    },
    releases: [listed('Vault', 'Cour 2')],
    ownership: 'named',
  },
  {
    name: 'every episode of the part held by name',
    season: { have: ['Vault'], precise_part_ownership: true, owned_by_part: { '': ['Vault'] } },
    releases: [listed('Vault')],
    ownership: 'named',
  },
  {
    name: 'a group name in the season without episodes named per part',
    season: { have: ['Vault'] },
    releases: [listed('Vault')],
    ownership: 'named',
  },
  {
    name: 'group names compared trimmed and in any case',
    season: { have: [' vault '] },
    releases: [listed('Vault')],
    ownership: 'named',
  },
  {
    name: 'some of the part held by name',
    season: { have: ['Vault'], precise_part_ownership: true, owned_by_part: {}, have_by_part: { '': ['Vault'] } },
    releases: [listed('Vault')],
    ownership: 'partial',
  },
  {
    name: 'holding every episode of one cour is not holding some of the next',
    season: {
      have: ['Vault'],
      precise_part_ownership: true,
      owned_by_part: { 'Cour 1': ['Vault'] },
      have_by_part: { 'Cour 1': ['Vault'] },
    },
    releases: [listed('Vault', 'Cour 2')],
    ownership: 'none',
  },
  {
    name: 'an older result without episodes named per part is never partial',
    season: { have: ['Other'], have_by_part: { '': ['Vault'] } },
    releases: [listed('Vault')],
    ownership: 'none',
  },
  {
    name: 'another group in the files',
    season: { have: ['Other'], precise_part_ownership: true, owned_by_part: { '': ['Other'] } },
    releases: [listed('Vault')],
    ownership: 'none',
  },
]

for (const { name, season, releases, ownership } of cases)
  test(`a saved result's ownership: ${name}`, () => {
    const result = saved(season, releases)
    assert.equal(releaseOwnership(result.releases[0]), ownership)
    assert.equal(
      releaseOwned(result.releases[0]),
      ownership === 'verified' || ownership === 'named',
      'Held means verified or held by name',
    )
  })

test("a saved result's part is settled by a held release that settles it, its kind deciding where nothing is saved", () => {
  const best = saved({ have: ['Vault'] }, [listed('Vault')])
  assert.deepEqual(
    best.parts?.filter(part => part.settled).map(part => part.label),
    [''],
  )
  assert.equal(seasonPart(best, '')?.settled, true)
  const alternative = saved({ have: ['Vault'] }, [listed('Vault', '', { kind: 'alt' })])
  assert.deepEqual(
    alternative.parts?.filter(part => part.settled).map(part => part.label),
    [],
    'A held alternative does not settle the part',
  )
  const accepted = saved({ have: ['Vault'] }, [listed('Vault', '', { kind: 'alt', satisfies: true })])
  assert.deepEqual(
    accepted.parts?.filter(part => part.settled).map(part => part.label),
    [''],
    'Unless it was saved as settling it',
  )
  const strict = saved({ have: ['Vault'] }, [listed('Vault', '', { satisfies: false })])
  assert.deepEqual(
    strict.parts?.filter(part => part.settled).map(part => part.label),
    [],
    'Nor does a best release saved as not settling it',
  )
  const cours = saved({ have: ['Vault'], precise_part_ownership: true, owned_by_part: { 'Cour 1': ['Vault'] } }, [
    listed('Vault', 'Cour 1'),
    listed('Vault', 'Cour 2'),
  ])
  assert.deepEqual(
    cours.parts?.filter(part => part.settled).map(part => part.label),
    ['Cour 1'],
  )
})

test('a result saved with its ownership is read as saved, and reading it again changes nothing', () => {
  const result = saved({ have: ['Vault'], settled_parts: ['Cour 1'], verified_by_part: { 'Cour 2': ['Vault'] } }, [
    listed('Vault', 'Cour 1', { ownership: 'named' }),
    listed('Vault', 'Cour 2', { ownership: 'mismatched', files_match: true }),
    listed('Other', 'Cour 2', { ownership: 'none' }),
    listed('Else', 'Cour 2', { ownership: 'owned' }),
  ])
  assert.deepEqual(
    result.parts?.filter(part => part.settled).map(part => part.label),
    ['Cour 1'],
  )
  assert.deepEqual(
    result.releases.map(release => release.ownership),
    ['named', 'mismatched', undefined, undefined],
    'Legacy facts are ignored, none is left out, and a reason this version does not know reads as none',
  )
  assert.deepEqual(normalizeResults([result]), [result])
})
