import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeResults } from '../server/result-model.js'
import { releaseOwned, releaseOwnership } from '../shared/release-ownership.js'
import { partRecord } from './support/season-result.js'

const record = (key: string) => partRecord({ key })

let hashes = 0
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

const saved = (releases: Record<string, unknown>[]) => {
  const [result] = normalizeResults([
    {
      key: 'k',
      title: 'Show',
      status: 'upgrade',
      have: ['Vault'],
      parts: [record('Cour 1'), record('Cour 2')],
      releases,
    },
  ])
  return result
}

test('a saved ownership is read as saved, only a verified or named release is owned, and reading again changes nothing', () => {
  const result = saved([
    listed('Vault', 'Cour 1', { ownership: 'verified' }),
    listed('Vault', 'Cour 2', { ownership: 'named' }),
    listed('Vault', 'Cour 2', { ownership: 'sibling' }),
    listed('Vault', 'Cour 2', { ownership: 'mismatched' }),
    listed('Vault', 'Cour 2', { ownership: 'partial' }),
    listed('Other', 'Cour 2'),
    listed('Else', 'Cour 2', { ownership: 'owned' }),
  ])
  assert.deepEqual(result.releases.map(releaseOwnership), [
    'verified',
    'named',
    'sibling',
    'mismatched',
    'partial',
    'none',
    'none',
  ])
  assert.deepEqual(result.releases.map(releaseOwned), [true, true, false, false, false, false, false])
  assert.deepEqual(normalizeResults([result]), [result])
})
