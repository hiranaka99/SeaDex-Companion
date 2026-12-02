import assert from 'node:assert/strict'
import { test } from 'node:test'
import { releaseOwned, releaseOwnership, type Ownership } from '../shared/download-plan.js'

type Facts = Parameters<typeof releaseOwnership>[0]
type Release = Parameters<typeof releaseOwnership>[1]

const listed = (releaseGroup: string, part = '', files_match?: boolean): Release => ({
  releaseGroup,
  part,
  ...(files_match === undefined ? {} : { files_match }),
})

const cases: { name: string; season: Facts; release: Release; ownership: Ownership }[] = [
  {
    name: 'files matching the release byte for byte',
    season: { have: [] },
    release: listed('Vault', '', true),
    ownership: 'verified',
  },
  {
    name: 'an older result that only knows the match per group',
    season: { have: ['Vault'], verified_by_part: { '': ['Vault'] } },
    release: listed('Vault'),
    ownership: 'verified',
  },
  {
    name: "the group's other release of the part matches",
    season: { have: ['Vault'], releases: [listed('Vault'), listed('Vault', '', true)] },
    release: listed('Vault'),
    ownership: 'sibling',
  },
  {
    name: "the group's release of another part matching says nothing of this part",
    season: {
      have: ['Vault'],
      precise_part_ownership: true,
      owned_by_part: { 'Cour 1': ['Vault'], 'Cour 2': ['Vault'] },
      releases: [listed('Vault', 'Cour 1', true), listed('Vault', 'Cour 2')],
    },
    release: listed('Vault', 'Cour 2'),
    ownership: 'named',
  },
  {
    name: "the group's files differ in size",
    season: { have: ['Vault'], mismatched_by_part: { '': ['Vault'] } },
    release: listed('Vault'),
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
    release: listed('Vault', 'Cour 2'),
    ownership: 'named',
  },
  {
    name: 'every episode of the part held by name',
    season: { have: ['Vault'], precise_part_ownership: true, owned_by_part: { '': ['Vault'] } },
    release: listed('Vault'),
    ownership: 'named',
  },
  {
    name: 'a group name in the season without episodes named per part',
    season: { have: ['Vault'] },
    release: listed('Vault'),
    ownership: 'named',
  },
  {
    name: 'group names compared trimmed and in any case',
    season: { have: [' vault '] },
    release: listed('Vault'),
    ownership: 'named',
  },
  {
    name: 'some of the part held by name',
    season: {
      have: ['Vault'],
      precise_part_ownership: true,
      owned_by_part: {},
      have_by_part: { '': ['Vault'] },
    },
    release: listed('Vault'),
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
    release: listed('Vault', 'Cour 2'),
    ownership: 'none',
  },
  {
    name: 'an older result without episodes named per part is never partial',
    season: { have: ['Other'], have_by_part: { '': ['Vault'] } },
    release: listed('Vault'),
    ownership: 'none',
  },
  {
    name: 'another group in the files',
    season: { have: ['Other'], precise_part_ownership: true, owned_by_part: { '': ['Other'] } },
    release: listed('Vault'),
    ownership: 'none',
  },
]

for (const { name, season, release, ownership } of cases)
  test(`ownership: ${name}`, () => {
    assert.equal(releaseOwnership(season, release), ownership)
    assert.equal(
      releaseOwned(season, release),
      ownership === 'verified' || ownership === 'named',
      'Held means verified or held by name',
    )
  })
