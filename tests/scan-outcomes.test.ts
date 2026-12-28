import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { recentLog } from '../server/logging.js'
import { loadNotified, saveNotified } from '../server/notifications.js'
import { setExclusion } from '../server/user-rules.js'
import { anyPartIgnored } from '../shared/download-plan.js'
import { ignoreTargets } from '../shared/ignore-targets.js'
import { seasonPart } from '../shared/season-parts.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { isolateScans, scannedLibrary, seasonCandidate, type HeldEpisodes } from './support/scanned-library.js'

const EPISODES = Array.from({ length: 12 }, (_, index) => index + 1)
const remux = seasonCandidate('Remux', 6, 'a')
const encode = seasonCandidate('Encode', 1.5, 'b')

describe('an upgrade that was announced', () => {
  isolateScans({ beforeEach, afterEach })

  test('is announced again when SeaDex picks its group anew after another group was the upgrade', async () => {
    const show = scannedLibrary([
      { title: 'Show', releases: [remux] },
      { title: 'Other', releases: [remux] },
    ])
    const announced = async () => {
      await show.scan()
      return show.announced().map(result => [result.title, result.best_group])
    }
    assert.deepEqual(await announced(), [
      ['Show', 'Remux'],
      ['Other', 'Remux'],
    ])
    show.list('Show', [encode])
    assert.deepEqual(await announced(), [['Show', 'Encode']])
    show.hold('Show', { Encode: EPISODES })
    assert.deepEqual(await announced(), [], 'The best release is owned')
    show.list('Show', [{ ...remux, info_hashes: ['c'.repeat(40)] }])
    assert.deepEqual(await announced(), [['Show', 'Remux']], 'A new upgrade over the best release owned')
    assert.deepEqual(await announced(), [])
  })

  test('is announced once its files are replaced, whether or not a scan that found Radarr down saw them', async () => {
    const show = scannedLibrary([
      { title: 'Show', releases: [seasonCandidate('Remux', 1, 'a')] },
      { title: 'Film', movie: true, releases: [encode] },
    ])
    await show.scan()
    show.hold('Show', { Remux: EPISODES })
    await show.scanWithRadarrDown()
    assert.equal(show.season('Show').status, 'best')
    show.hold('Show', { Old: EPISODES })
    await show.scanWithRadarrDown()
    assert.deepEqual(show.announced(), [])
    await show.scan()
    assert.deepEqual(
      show.announced().map(result => [result.title, Boolean(result.regression)]),
      [['Show', true]],
    )
  })

  test('is not announced again when a scan finds no AniList match for its title in between', async () => {
    const show = scannedLibrary([{ title: 'Show', releases: [remux] }])
    await show.scan()
    show.unmatch('Show')
    await show.scan()
    show.match('Show')
    await show.scan()
    assert.equal(show.season('Show').best_group, 'Remux')
    assert.deepEqual(show.announced(), [])
  })
})

describe('an announced upgrade of one cour', () => {
  isolateScans({ beforeEach, afterEach })

  const listed = (group: string, hash: string, first = 1) => {
    const whole = seasonCandidate(group, 6, hash)
    const source_files = whole.source_files!.map((file, index) => ({
      ...file,
      name: `Show - S01E${String(index + first).padStart(2, '0')}.mkv`,
    }))
    return { ...whole, source_files }
  }
  const second = listed('Second', 'c', 13)
  const SECOND_EPISODES = EPISODES.map(episode => episode + 12)

  async function splitShow({ held, ignored }: { held: HeldEpisodes; ignored?: 'Cour 1' }) {
    const show = scannedLibrary([
      { title: 'Show', releases: [remux], held, cours: { counts: [12, 12], secondReleases: [second] } },
    ])
    await show.scan()
    const { library_key } = show.season('Show')
    if (ignored) {
      saveNotified(new Set())
      await setExclusion(library_key, 1, ignored, true)
      await show.scan()
    }
    assert.equal(show.announced().length, 1)
    return { ...show, library_key: library_key }
  }
  const old = { Old: [...EPISODES, ...SECOND_EPISODES] }
  const ownsFirst = { Remux: EPISODES, Old: SECOND_EPISODES }
  const copy = listed('Copy', 'd')

  test('is not repeated when SeaDex changes the release of an ignored cour, or changes it back', async () => {
    const show = await splitShow({ held: old, ignored: 'Cour 1' })
    for (const releases of [[encode], [remux], []]) {
      show.list('Show', releases)
      await show.scan()
      assert.deepEqual(show.announced(), [])
    }
  })

  test('is not repeated when an owned cour gets another target that leaves it settled, or loses it', async () => {
    const show = await splitShow({ held: ownsFirst })
    const smallest = { release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, size: 'smallest' as const } }
    const smaller = { ...copy, size: remux.size / 2 }
    show.list('Show', [remux, smaller])
    await show.scan(smallest)
    assert.equal(show.season('Show').best_group, 'Copy + Second')
    assert.equal(seasonPart(show.season('Show'), 'Cour 1')?.settled, true)
    assert.deepEqual(show.announced(), [])
    show.list('Show', [remux])
    await show.scan(smallest)
    assert.deepEqual(show.announced(), [])
  })

  test('is followed by another when the other cour gets an upgrade too, and each time one comes back', async () => {
    const show = await splitShow({ held: ownsFirst })
    for (let times = 0; times < 2; times++) {
      show.hold('Show', old)
      await show.scan()
      assert.equal(show.announced().length, 1, 'The files of Cour 1 were replaced')
      show.hold('Show', ownsFirst)
      await show.scan()
      assert.deepEqual(show.announced(), [])
    }
    show.list('Show', [encode])
    await show.scan()
    assert.equal(show.announced().length, 1, 'SeaDex lists another release for Cour 1')
  })

  test('is not repeated when the ignore of the other cour ends without an upgrade', async () => {
    const show = await splitShow({ held: old })
    await setExclusion(show.library_key, 1, 'Cour 1', true, ignoreTargets(show.season('Show'), 'Cour 1'))
    show.list('Show', [])
    await show.scan()
    assert.equal(anyPartIgnored(show.season('Show')), false)
    assert.deepEqual(show.announced(), [])
  })

  describe('that an earlier version saved', () => {
    const saved = (...keys: string[]) => saveNotified(new Set(keys))

    test('is not repeated by the first scan after the update or a later one', async () => {
      for (const held of [old, ownsFirst]) {
        const show = await splitShow({ held })
        saved('Sonarr:42:1:Long Gone', 'Sonarr:42:1:Remux + Second', 'Sonarr:7:1:Elsewhere')
        await show.scan()
        assert.deepEqual(show.announced(), [])
        assert.ok(loadNotified().has('Sonarr:7:1:Elsewhere'), 'A season outside the results is kept')
        await setExclusion(show.library_key, 1, 'Cour 1', true)
        show.list('Show', [encode])
        await show.scan()
        assert.deepEqual(show.announced(), [])
        await setExclusion(show.library_key, 1, 'Cour 1', false)
      }
    })

    test('is not repeated when an ignored cour changed since', async () => {
      const show = await splitShow({ held: old, ignored: 'Cour 1' })
      saved('Sonarr:42:1:Remux + Second')
      show.list('Show', [encode])
      await show.scan()
      assert.deepEqual(show.announced(), [])
    })

    test('is followed by another for a release SeaDex lists since', async () => {
      const show = await splitShow({ held: old })
      saved('Sonarr:42:1:Remux + Second')
      show.list('Show', [encode])
      await show.scan()
      assert.equal(show.announced().length, 1)
    })
  })
})

describe('what a scan tells the import follow-through', () => {
  isolateScans({ beforeEach, afterEach })

  test('is which titles it read, without those left out or of an instance that did not answer', async () => {
    const library = scannedLibrary([
      { title: 'Show', releases: [remux] },
      { title: 'Other', releases: [remux] },
      { title: 'Film', releases: [remux], movie: true },
    ])
    const keys = { sonarr_key: 'key', radarr_url: 'http://radarr', radarr_key: 'key' }
    await library.scan(keys)
    assert.deepEqual(library.titlesRead(), ['Sonarr:item1', 'Sonarr:item2', 'Radarr:item3'])
    await library.scan(keys, { sonarr: [2] })
    assert.deepEqual(library.titlesRead(), ['Sonarr:item2'])
    await library.scanWithRadarrDown()
    assert.deepEqual(library.titlesRead(), ['Sonarr:item1', 'Sonarr:item2'])
  })
})

describe('the log line of a finished scan', () => {
  isolateScans({ beforeEach, afterEach })

  test('counts a season whose upgrade is ignored as ignored', async () => {
    const show = scannedLibrary([
      { title: 'Show', releases: [remux] },
      { title: 'Other', releases: [remux] },
    ])
    await show.scan()
    await setExclusion(show.season('Show').library_key, 1, '', true)
    await show.scan()
    const finished = recentLog().lines.filter(line => line.includes('Scan finished in'))
    assert.match(finished.at(-1)!, /2 results \(1 upgrade, 1 ignored\)/)
  })
})
