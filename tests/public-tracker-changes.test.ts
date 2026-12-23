import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { setExclusion } from '../server/user-rules.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import type { Config } from '../shared/contracts.js'
import { isolateScans, scannedLibrary, seasonCandidate, type ScannedTitle } from './support/scanned-library.js'

const EPISODES = Array.from({ length: 12 }, (_, index) => index + 1)
const priv = seasonCandidate('Priv', 3, 'a', { tracker: 'AB', info_hashes: ['<redacted>'] })
const publicAlternative = seasonCandidate('Encode', 1, 'b', { is_best: false })

function library(title: Omit<ScannedTitle, 'title'>, trackers: Config['tracker_mode'] = 'public') {
  const scans = scannedLibrary([{ title: 'Show', notes: 'Priv has the best video.', ...title }], {
    tracker_mode: trackers,
  })
  return {
    ...scans,
    hold: (group: string) => scans.hold('Show', { [group]: EPISODES }),
    list: (releases: ScannedTitle['releases']) => scans.list('Show', releases),
    changes: () => scans.recordedChanges('Show').map(change => change.description),
    history: () => scans.historyChanges().map(({ type, from, to, details }) => ({ type, from, to, details })),
    notices: () => scans.announced().map(({ regression, change_details }) => ({ regression, change_details })),
  }
}

describe('in public-tracker mode, a private release listed because the library holds it', () => {
  isolateScans({ beforeEach, afterEach })

  test('is no SeaDex change when other files replace it: the season is no longer best', async () => {
    const show = library({ releases: [priv, publicAlternative], held: { Priv: EPISODES } })
    await show.scan()
    show.hold('Weekly')
    await show.scan()
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [
      { type: 'regression', from: 'best', to: 'upgrade', details: ['Your files changed: Priv → Weekly'] },
    ])
    assert.deepEqual(show.notices(), [{ regression: 'Your files changed: Priv → Weekly', change_details: undefined }])
  })

  test('is no SeaDex change when it was the only one listed', async () => {
    const show = library({ releases: [priv], held: { Priv: EPISODES } })
    await show.scan()
    show.hold('Weekly')
    await show.scan()
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [
      { type: 'regression', from: 'best', to: 'missing', details: ['Your files changed: Priv → Weekly'] },
    ])
    assert.deepEqual(show.notices(), [{ regression: 'Your files changed: Priv → Weekly', change_details: undefined }])
    await show.scan()
    assert.deepEqual([show.history(), show.notices()], [[], []], 'It is reported once')
  })

  test('is no SeaDex change when it is imported', async () => {
    const show = library({ releases: [priv, publicAlternative] })
    await show.scan()
    show.hold('Priv')
    await show.scan()
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [{ type: 'resolved', from: 'upgrade', to: 'best', details: [] }])
  })

  test('is no SeaDex change when it is imported as the only one listed', async () => {
    const show = library({ releases: [priv] })
    await show.scan()
    show.hold('Priv')
    await show.scan()
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [{ type: 'changed', from: 'missing', to: 'best', details: [] }])
  })

  test('is no SeaDex change where a size limit rules out the other releases', async () => {
    const tooLarge = seasonCandidate('Remux', 9, 'c')
    const preferences = { release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, max_episode_gb: 5 } }
    const show = library({ releases: [priv, tooLarge] })
    await show.scan(preferences)
    show.hold('Priv')
    await show.scan(preferences)
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [{ type: 'changed', from: 'missing', to: 'best', details: [] }])

    show.hold('Weekly')
    await show.scan(preferences)
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [
      { type: 'regression', from: 'best', to: 'missing', details: ['Your files changed: Priv → Weekly'] },
    ])
    assert.deepEqual(show.notices(), [{ regression: 'Your files changed: Priv → Weekly', change_details: undefined }])
  })

  test('leaves a real SeaDex change of the same scan reported', async () => {
    const show = library({ releases: [priv, publicAlternative], held: { Priv: EPISODES } })
    await show.scan()
    show.hold('Weekly')
    show.list([
      { ...priv, quality: '2160p' },
      { ...publicAlternative, info_hashes: ['d'.repeat(40)] },
    ])
    await show.scan()
    assert.deepEqual(show.changes(), ['Encode (Nyaa) · Torrent changed'])
    assert.deepEqual(show.history(), [
      { type: 'upgrade', from: 'best', to: 'upgrade', details: ['Encode (Nyaa) · Torrent changed'] },
    ])
  })

  test('is announced as lost only where the season is not ignored', async () => {
    const show = library({ releases: [priv], held: { Priv: EPISODES } })
    await show.scan()
    await setExclusion(show.season('Show').library_key!, 1, '', true)
    show.hold('Weekly')
    await show.scan()
    assert.equal(show.history()[0]?.type, 'regression')
    assert.deepEqual(show.notices(), [])
  })

  test('is a change like any other when the season loses its AniList match', async () => {
    const show = library({ releases: [priv], held: { Priv: EPISODES } })
    await show.scan()
    show.unmatch('Show')
    await show.scan()
    assert.deepEqual(show.changes().slice(0, 1), ['Best release removed: Priv'])
    assert.ok(!show.changes().includes('S01 now covered'))
  })

  test('is no SeaDex change when the tracker mode changes', async () => {
    const show = library({ releases: [priv, publicAlternative] })
    await show.scan({ tracker_mode: 'private' })
    await show.scan()
    assert.deepEqual([show.changes(), show.history()], [[], []])
    await show.scan({ tracker_mode: 'private' })
    assert.deepEqual([show.changes(), show.history()], [[], []])
  })
})

describe('with private trackers included, a held release over the size limit', () => {
  isolateScans({ beforeEach, afterEach })
  const preferences = { release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, max_episode_gb: 2 } }

  test('is no SeaDex change when it is imported or replaced', async () => {
    const show = library({ releases: [priv] }, 'private')
    await show.scan(preferences)
    show.hold('Priv')
    await show.scan(preferences)
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [{ type: 'changed', from: 'missing', to: 'best', details: [] }])

    show.hold('Weekly')
    await show.scan(preferences)
    assert.deepEqual(show.changes(), [])
    assert.deepEqual(show.history(), [
      { type: 'regression', from: 'best', to: 'missing', details: ['Your files changed: Priv → Weekly'] },
    ])
    assert.deepEqual(show.notices(), [{ regression: 'Your files changed: Priv → Weekly', change_details: undefined }])
  })
})
