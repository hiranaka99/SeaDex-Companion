import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { historyDetails } from '../frontend/src/history.js'
import { reviewIgnores } from '../server/ended-ignores.js'
import { loadNotified, saveNotified } from '../server/notifications.js'
import { offeredUpgrades } from '../server/notified-upgrades.js'
import { RESULTS_FILE } from '../server/paths.js'
import { compareScans } from '../server/scan-comparison.js'
import { loadUserRules, setExclusion, setSeasonMapping } from '../server/user-rules.js'
import { saveUserRules } from './support/user-rules.js'
import { filesSourceId } from '../server/source-files.js'
import { ignoreHolds, ignoreTargets } from '../shared/ignore-targets.js'
import { seasonIgnoreKind, seasonParts } from '../shared/season-parts.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import type { ResultItem } from '../shared/contracts.js'
import type { ProwlarrIndexer } from '../server/prowlarr.js'
import type { Config, ReleaseCandidate } from '../server/types.js'
import { withoutComparedFields } from './support/results.js'
import { resetRuntimeForTests } from './support/runtime.js'
import {
  GB,
  heldTitle,
  isolateScans,
  scannedLibrary,
  seasonCandidate,
  splitCandidate,
  type SplitSeason,
} from './support/scanned-library.js'

const remux = seasonCandidate('Remux', 6, 'a')
const encode = seasonCandidate('Encode', 1.5, 'b')
const replacedRemux = { ...remux, info_hashes: ['d'.repeat(40)] }
const second = seasonCandidate('Second', 6, 'c', {
  source_files: remux.source_files!.map((file, index) => ({ ...file, name: `Show - S01E${index + 13}.mkv` })),
})
const longer: ReleaseCandidate = {
  ...encode,
  is_best: false,
  file_count: 13,
  source_files: [...encode.source_files!, { ...encode.source_files![0], name: 'Show - S01E13.mkv' }],
}

test('a scan reads target ignores once and ends them in assessment and rule order', () => {
  const targets = ignoreTargets({ releases: [{ ...remux, target: true }] }, '')
  const exclusions = ['Sonarr:item1:2:*', 'Sonarr@other:item1:3:Part: 2', 'Sonarr:item10:1:*', 'Sonarr@other:item1:1:*']
  let reads = 0
  const stored = Object.fromEntries(exclusions.map(key => [key, targets]))
  const rules = {
    mappings: {},
    exclusions,
    ignore_targets: new Proxy(stored, {
      ownKeys(record) {
        reads++
        return Reflect.ownKeys(record)
      },
    }),
  }
  const assessed = [{ ...heldTitle(1, 'Other'), instance: 'other' }, heldTitle(1, 'Show')]
  const { ending } = reviewIgnores(compareScans([], []), rules, assessed, () => false)
  assert.deepEqual(
    ending.map(({ title, ignore }) => [title, ignore.season, ignore.part]),
    [
      ['Other', 1, ''],
      ['Other', 3, 'Part: 2'],
      ['Show', 2, ''],
    ],
  )
  assert.ok(reads <= 1, `Read all target ignores ${reads} times`)
})

function library(
  releases = [remux, encode],
  settings: Partial<Config> = {},
  { cours, indexers, otherIsMovie }: { cours?: SplitSeason; indexers?: ProwlarrIndexer[]; otherIsMovie?: boolean } = {},
) {
  const scans = scannedLibrary(
    [
      { title: 'Show', releases, cours },
      { title: 'Other', releases: [remux, encode], movie: otherIsMovie },
    ],
    settings,
    indexers,
  )
  const ignoreSeason = (title: string, seasonNumber: number, part = '') => {
    const result = scans.season(title)
    return setExclusion(result.library_key, seasonNumber, part, true, ignoreTargets(result, part))
  }
  return {
    ...scans,
    ignoreUntilChanged: (title: string) => ignoreSeason(title, 1),
    ignoreGoneSeason: ignoreSeason,
    ignorePart: (title: string, part: string) => ignoreSeason(title, 1, part),
    ignoreAlways: (title: string) => setExclusion(scans.season(title).library_key, 1, '', true),
    ignored: (title: string) => seasonIgnoreKind(scans.season(title)) ?? null,
    endedLines: () =>
      scans
        .historyChanges()
        .flatMap(change =>
          (change.details ?? [])
            .filter(line => line.includes('no longer ignored'))
            .map(line => `${change.title}: ${line}`),
        ),
  }
}

/** The saved results as a version with another season scope wrote them, so the next scan judges every season afresh. */
function saveAsOlderVersion(asSaved = (season: ResultItem) => season) {
  const saved = JSON.parse(readFileSync(RESULTS_FILE, 'utf8')) as {
    settings: { assessment: string }
    results: ResultItem[]
  }
  const assessment = saved.settings.assessment.replace(/"season_scope":\d+/, '"season_scope":1')
  assert.notEqual(assessment, saved.settings.assessment)
  writeFileSync(
    RESULTS_FILE,
    JSON.stringify({ ...saved, settings: { ...saved.settings, assessment }, results: saved.results.map(asSaved) }),
  )
  resetRuntimeForTests()
}

describe('an ignore until SeaDex changes', () => {
  isolateScans({ beforeEach, afterEach })

  test('ends when SeaDex marks a new best release that becomes the target, and scan history says why', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await show.scan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'Nothing changed, so the ignore holds')
    assert.deepEqual(show.endedLines(), [])

    show.list('Show', [{ ...remux, is_best: false }, { ...encode, is_best: false }, seasonCandidate('Newer', 8, 'c')])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
  })

  describe('when Sonarr adds an episode that only a listed alternative has', () => {
    async function ignoredShow(listed: ReleaseCandidate[]) {
      const show = library(listed)
      await show.scan()
      await show.ignoreUntilChanged('Show')
      show.addEpisodes('Show')
      return show
    }

    test('ends, and scan history says that its target changed', async () => {
      const show = await ignoredShow([remux, longer])
      await show.scan()
      assert.equal(show.ignored('Show'), null, 'The alternative is a second target')
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
      assert.deepEqual(
        show.announced().map(result => [result.title, result.change_details]),
        [['Show', undefined]],
        'The notification names no SeaDex change',
      )
    })

    test('ends when SeaDex lists another release at the same time', async () => {
      const show = await ignoredShow([remux, longer])
      show.list('Show', [remux, longer, seasonCandidate('Dub', 2, 'e', { is_best: false })])
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('ends when SeaDex listed that alternative at the same time', async () => {
      const show = await ignoredShow([remux])
      show.list('Show', [remux, longer])
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('ends when SeaDex adds a copy of that alternative on another tracker at the same time', async () => {
      const show = await ignoredShow([remux, longer])
      show.list('Show', [remux, longer, { ...longer, tracker: 'AB', info_hashes: [] }])
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('ends without naming the preferences when only the file check was switched off', async () => {
      const show = await ignoredShow([remux, longer])
      await show.scan({ verify_release_files: false })
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('ends without naming the preferences at the first scan after an update that judges seasons otherwise', async () => {
      const show = await ignoredShow([remux, longer])
      saveAsOlderVersion()
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('ends at the first scan after 3.6.3, whose results lack the SeaDex listing', async () => {
      const show = await ignoredShow([remux, longer])
      saveAsOlderVersion(withoutComparedFields)
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('holds when no listed release has the episode', async () => {
      const show = await ignoredShow([remux, encode])
      await show.scan()
      assert.equal(show.ignored('Show'), 'until_targets_change')
    })
  })

  test('ends when a new best release outside the preferences leaves the season no target', async () => {
    const alternative = { ...encode, is_best: false }
    const show = library([alternative], {
      release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, max_episode_gb: 3 },
    })
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [alternative, remux])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
  })

  test('ends when the season is no longer matched to its AniList entry, and scan history says so', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.unmatch('Show')
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its AniList match changed'])
    show.match('Show')
    await show.scan()
    assert.deepEqual(
      show.announced().map(result => result.title),
      ['Show'],
    )
  })

  for (const part of ['', 'Cour 1']) {
    test(`announces the returning upgrade when S01 vanished while ${part || 'the season'} was ignored`, async () => {
      const show = library([remux], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
      await show.scan()
      const upgrades = offeredUpgrades(show.season('Show'))
      assert.equal(upgrades.length, 2)
      await show.ignorePart('Show', part)
      show.onlySeason('Show', 2)
      await show.scan()
      assert.equal(show.season('Show').season, 2)
      assert.deepEqual(loadUserRules().exclusions, [])
      const kept = loadNotified()
      assert.deepEqual(
        upgrades.filter(({ key }) => kept.has(key)).map(upgrade => upgrade.part),
        part ? ['Cour 2'] : [],
      )
      show.onlySeason('Show', 1)
      await show.scan()
      assert.deepEqual(
        show.announced().map(result => result.title),
        ['Show'],
      )
    })
  }

  test('keeps Cour 2 when an older Discord announcement named both parts and Cour 1 loses its match', async () => {
    const show = library([remux], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
    await show.scan()
    await show.ignorePart('Show', 'Cour 1')
    const upgrades = offeredUpgrades(show.season('Show'))
    saveNotified(new Set(['Sonarr:42:1:Remux + Second']))
    show.unmatch('Show')
    await show.scan()
    const kept = loadNotified()
    assert.deepEqual(
      upgrades.filter(({ key }) => kept.has(key)).map(upgrade => upgrade.part),
      ['Cour 2'],
    )
  })

  test('keeps Ignore always for Cour 1 when switching the whole season while the part has no name', async () => {
    const show = library([remux], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
    await show.scan()
    await setExclusion('Sonarr:item1', 1, 'Cour 1', true)
    await show.ignoreAlways('Show')
    show.listEpisodes('Show', 12)
    show.countCours('Show', [12])
    await show.scan()
    const season = show.season('Show')
    const [part] = seasonParts(season)
    assert.equal(part.key, '')
    await setExclusion(season.library_key, 1, '', true, ignoreTargets(season, ''), part.anilistId)
    show.countCours('Show', [12, 12])
    show.listEpisodes('Show', 24)
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(
      seasonParts(show.season('Show')).map(part => part.ignored),
      [true, false],
    )
  })

  test('names the corrected match when the original entry becomes Cour 2', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await setSeasonMapping('Sonarr:item1', 1, [43, 42])
    await show.scan()
    assert.deepEqual(
      seasonParts(show.season('Show')).map(part => part.anilistId),
      [43, 42],
    )
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its AniList match changed'])
  })

  describe('ends when SeaDex lists the best release on another tracker too, and that copy becomes the target', () => {
    const onTracker = (tracker: string): ReleaseCandidate => ({ ...remux, tracker, info_hashes: [] })

    test('as the only copy Prowlarr can reach', async () => {
      const animeBytes: ProwlarrIndexer = {
        id: 1,
        name: 'AnimeBytes',
        protocol: 'torrent',
        privacy: 'private',
        aliases: ['animebytes'],
      }
      const show = library(
        [onTracker('BTN')],
        {
          tracker_mode: 'reachable',
          prowlarr_enabled: true,
          prowlarr_url: 'http://prowlarr.test',
          prowlarr_key: 'key',
        },
        { indexers: [animeBytes] },
      )
      await show.scan()
      await show.ignoreUntilChanged('Show')
      show.list('Show', [onTracker('BTN'), onTracker('AB')])
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('as the only copy off an ignored tracker', async () => {
      const alternative = { ...encode, tracker: 'AnimeTosho', is_best: false }
      const show = library([remux, alternative], {
        release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, ignored_trackers: ['Nyaa'], accept_alternatives: true },
      })
      await show.scan()
      await show.ignoreUntilChanged('Show')
      show.list('Show', [remux, alternative, onTracker('AB')])
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })
  })

  test('ends when SeaDex replaces the torrent of an ignored cour, not when AniList adds a third cour', async () => {
    for (const replaced of [false, true]) {
      const show = library([remux], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
      await show.scan()
      await show.ignorePart('Show', 'Cour 1')
      show.countCours('Show', [12, 12, 12])
      show.addEpisodes('Show', 12)
      if (replaced) show.list('Show', [replacedRemux])
      await show.scan()
      assert.equal(seasonParts(show.season('Show')).length, 3)
      assert.deepEqual(show.endedLines(), replaced ? ['Show: Cour 1 no longer ignored: its target changed'] : [])
    }
  })

  test('holds for a first cour at every episode count, whether AniList lists a second one or not', async () => {
    for (const until of [true, false]) {
      const show = library([remux], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
      show.listEpisodes('Show', 7)
      await show.scan()
      if (until) await show.ignorePart('Show', 'Cour 1')
      else await setExclusion('Sonarr:item1', 1, 'Cour 1', true)
      const airing: [number, number[]][] = [
        [7, [12, 12]],
        [11, [12, 12]],
        [12, [12, 12]],
        [12, [12]],
        [12, [12, 12]],
        [13, [12, 12]],
        [24, [12, 12]],
      ]
      for (const [episodes, counts] of airing) {
        show.listEpisodes('Show', episodes)
        show.countCours('Show', counts)
        await show.scan()
        const at = `${episodes} episodes of ${counts.join(' + ')}`
        assert.deepEqual(
          seasonParts(show.season('Show')).map(part => part.ignored),
          episodes > 12 ? [true, false] : [true],
          at,
        )
        assert.deepEqual(show.endedLines(), [], at)
        if (episodes === 12) assert.deepEqual(show.recordedChanges('Show'), [], at)
        assert.equal(show.ignored('Show') !== null, counts.length === 1, `The season is ignored whole: ${at}`)
      }
    }
  })

  test('is announced again when it ended after its cour lost its name', async () => {
    const show = library([remux], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
    show.listEpisodes('Show', 12)
    await show.scan()
    await show.ignorePart('Show', 'Cour 1')
    show.countCours('Show', [12])
    await show.scan()
    assert.deepEqual([seasonParts(show.season('Show'))[0].key, show.ignored('Show')], ['', 'until_targets_change'])
    assert.deepEqual(show.announced(), [])
    show.list('Show', [replacedRemux])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(
      show.announced().map(result => result.title),
      ['Show'],
    )
  })

  test('saved by 3.6.3 for a first cour holds when the cour has no name at the first scan after the update', async () => {
    for (const until of [true, false]) {
      const show = library([remux], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
      show.listEpisodes('Show', 12)
      await show.scan()
      if (until) await show.ignorePart('Show', 'Cour 1')
      else await setExclusion('Sonarr:item1', 1, 'Cour 1', true)
      const { ignored_entries: _entries, ...rules } = loadUserRules()
      saveUserRules(rules)
      show.countCours('Show', [12])
      await show.scan()
      assert.equal(seasonParts(show.season('Show'))[0].key, '')
      assert.equal(show.ignored('Show'), until ? 'until_targets_change' : 'always')
      assert.deepEqual([show.endedLines(), show.announced()], [[], []])
    }
  })

  test('holds for a season whose only part gets a name', async () => {
    const show = library([remux], {}, { cours: { counts: [12], secondReleases: [] } })
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.countCours('Show', [12, 12])
    await show.scan()
    assert.equal(seasonParts(show.season('Show'))[0].key, 'Cour 1')
    assert.equal(show.ignored('Show'), 'until_targets_change')
    assert.deepEqual([show.endedLines(), show.recordedChanges('Show')], [[], []])
  })

  test('names the AniList match when AniList splits an ignored season into cours', async () => {
    const show = library([remux], {}, { cours: { counts: [24], secondReleases: [second] } })
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.countCours('Show', [12, 12])
    await show.scan()
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its AniList match changed'])
  })

  test('ends when AniList moves an episode between cours, also as Sonarr adds one to the other', async () => {
    for (const addsEpisode of [false, true]) {
      const show = library([remux, longer], {}, { cours: { counts: [12, 12], secondReleases: [second] } })
      await show.scan()
      await show.ignorePart('Show', 'Cour 1')
      await show.scan()
      assert.deepEqual(show.endedLines(), [])
      show.countCours('Show', [13, 11])
      if (addsEpisode) show.addEpisodes('Show')
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: Cour 1 no longer ignored: its target changed'])
    }
  })

  test('names no cause when the ignored target was already gone at the last scan', async () => {
    const show = library()
    await show.scan()
    await setExclusion('Sonarr:item1', 1, '', true, ignoreTargets({ releases: [{ ...encode, target: true }] }, ''))
    await show.scan()
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
  })

  test('ends when changed release preferences pick another release, and scan history says so', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await show.scan({ release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, size: 'smallest' } })
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: your preferences now pick another release'])
  })

  describe('when the release preferences changed since the last scan', () => {
    const changed = (preferences: Partial<Config['release_preferences']>) => ({
      release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, ...preferences },
    })
    async function ignoredShow(listed: ReleaseCandidate[]) {
      const show = library(listed)
      await show.scan()
      await show.ignoreUntilChanged('Show')
      return show
    }

    for (const scan of ['single title', 'partial']) {
      test(`does not blame preferences already used by the last ${scan} scan`, async () => {
        const show = library([remux, encode], {}, { otherIsMovie: scan === 'partial' })
        await show.scan()
        const settings = changed({ size: 'smallest' })
        if (scan === 'partial') await show.scanWithRadarrDown(settings)
        else {
          await show.ignoreUntilChanged('Other')
          await show.scan(settings, { sonarr: [1] })
        }
        assert.equal(show.season('Show').best_group, 'Encode')
        await show.ignoreUntilChanged('Show')
        // Force the next scan to read the mixed settings from disk, as after a restart.
        writeFileSync(RESULTS_FILE, readFileSync(RESULTS_FILE))
        show.list('Show', [remux, { ...encode, info_hashes: ['e'.repeat(40)] }])
        await show.scan(settings)
        const expected = ['Show: S01 no longer ignored: its target changed']
        if (scan === 'single title')
          expected.push('Other: S01 no longer ignored: your preferences now pick another release')
        assert.deepEqual(show.endedLines().sort(), expected.sort())
      })
    }

    test('names no preference change when the earlier scan settings are unknown', async () => {
      const show = await ignoredShow([remux, encode])
      const { results } = JSON.parse(readFileSync(RESULTS_FILE, 'utf8'))
      writeFileSync(RESULTS_FILE, JSON.stringify({ results }))
      await show.scan(changed({ size: 'smallest' }))
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('uses the tracker mode of the title even after another title is scanned', async () => {
      const show = library()
      await show.scan()
      await show.scan({ tracker_mode: 'public' }, { sonarr: [1] })
      await show.ignoreUntilChanged('Show')
      await show.scan({}, { sonarr: [2] })
      show.list('Show', [replacedRemux, encode])
      await show.scan({ tracker_mode: 'public' })
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('does not guess which preferences a mixed scan from 3.9.0 used for the title', async () => {
      const show = library()
      await show.scan()
      const settings = changed({ size: 'smallest' })
      await show.scan(settings, { sonarr: [1] })
      await show.ignoreUntilChanged('Show')
      const saved = JSON.parse(readFileSync(RESULTS_FILE, 'utf8'))
      delete saved.settings.title_assessments
      writeFileSync(RESULTS_FILE, JSON.stringify(saved))
      show.list('Show', [remux, { ...encode, info_hashes: ['e'.repeat(40)] }])
      await show.scan(settings)
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('does not claim a new release was picked when preferences rule out every release', async () => {
      const show = await ignoredShow([remux])
      await show.scan(changed({ ignored_groups: ['Remux'] }))
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: your release preferences changed'])
    })

    test('ends when SeaDex replaced the torrent of a release that is still the target', async () => {
      const show = await ignoredShow([remux, encode])
      show.list('Show', [replacedRemux, encode])
      await show.scan(changed({ ignored_groups: ['Nobody'] }))
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: your preferences now pick another release'])
    })

    test('ends when SeaDex edited the release that is the target now', async () => {
      const show = await ignoredShow([remux, encode])
      show.list('Show', [remux, { ...encode, dual_audio: true }])
      await show.scan(changed({ size: 'smallest' }))
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: your preferences now pick another release'])
    })

    test('ends when Sonarr added an episode that only an alternative has', async () => {
      const show = await ignoredShow([remux, longer])
      show.addEpisodes('Show')
      await show.scan(changed({ ignored_groups: ['Nobody'] }))
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: your preferences now pick another release'])
    })

    test('names the AniList match when the season lost it', async () => {
      const show = await ignoredShow([remux, encode])
      show.unmatch('Show')
      await show.scan(changed({ ignored_groups: ['Nobody'] }))
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its AniList match changed'])
    })
  })

  test('holds when only a release that is not a target changes', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [remux, encode, seasonCandidate('Dub', 2, 'e', { is_best: false, dual_audio: true })])
    await show.scan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'A new alternative the app would not pick')
    show.list('Show', [remux, { ...encode, info_hashes: ['f'.repeat(40)] }])
    await show.scan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'A replaced torrent of a release that is no target')
    assert.deepEqual(show.endedLines(), [])
  })

  test("holds after part of its target was imported, until SeaDex changes one of the target's torrents", async () => {
    const volumes = splitCandidate('Remux', 6, ['a', 'c', 'd'])
    const changes: [string, ReleaseCandidate][] = [
      ['replaces', splitCandidate('Remux', 6, ['a', 'c', 'e'])],
      ['adds', splitCandidate('Remux', 6, ['a', 'c', 'd', 'e'])],
      ['removes', splitCandidate('Remux', 6, ['a', 'c'])],
    ]
    for (const [change, listed] of changes) {
      const show = library([volumes])
      await show.scan()
      await show.ignoreUntilChanged('Show')
      show.hold('Show', { Remux: [1, 2, 3, 4], Old: [5, 6, 7, 8, 9, 10, 11, 12] })
      await show.scan()
      assert.equal(show.ignored('Show'), 'until_targets_change', 'Only the library changed')
      assert.deepEqual(show.endedLines(), [])

      show.list('Show', [listed])
      await show.scan()
      assert.equal(show.ignored('Show'), null, `SeaDex ${change} a torrent`)
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    }
  })

  describe('on a release SeaDex gives no hash for', () => {
    const upload = (version: string, files = remux.source_files!): ReleaseCandidate => {
      const listed = files.map(file => ({ ...file, name: file.name.replace('.mkv', `${version}.mkv`) }))
      return {
        ...remux,
        tracker: 'AB',
        info_hashes: [],
        source_files: listed,
        private_sources: [{ id: filesSourceId(listed), files: listed }],
      }
    }

    test('ends when SeaDex replaces it by a v2', async () => {
      const show = library([upload('')])
      await show.scan()
      await show.ignoreUntilChanged('Show')
      await show.scan()
      assert.equal(show.ignored('Show'), 'until_targets_change')
      show.list('Show', [upload('v2')])
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    test('and saved by 3.8.0 holds at the first scan after the update, and ends at the v2 after that', async () => {
      const show = library([upload('')])
      await show.scan()
      await setExclusion('Sonarr:item1', 1, '', true, [
        { part: '', group: 'Remux', tracker: 'AB', info_hashes: [], listed: true },
      ])
      await show.scan()
      assert.equal(show.ignored('Show'), 'until_targets_change')
      show.list('Show', [upload('v2')])
      await show.scan()
      assert.equal(show.ignored('Show'), null)
    })

    test("of a movie holds when only another movie's upload in it is replaced", () => {
      const files = (name: string) => [
        { name, length: GB },
        { name: `${name} extra.mkv`, length: 1 },
      ]
      const movie = (first: string, second: string) => ({
        arr: 'Radarr',
        releases: [
          {
            releaseGroup: 'Remux',
            tracker: 'AB',
            info_hashes: [],
            target: true,
            selected_files: ['Second.mkv'],
            private_sources: [
              { id: first, files: files('First.mkv') },
              { id: second, files: files('Second.mkv') },
            ],
          },
        ],
      })
      const stored = ignoreTargets(movie('files:a', 'files:b'), '')
      assert.equal(ignoreHolds(stored, movie('files:c', 'files:b'), ''), true)
      assert.equal(ignoreHolds(stored, movie('files:a', 'files:c'), ''), false)
    })
  })

  describe('saved by 3.5.3, with only the torrents still wanted then', () => {
    const partlyHeld = { Remux: [1, 2, 3, 4], Old: [5, 6, 7, 8, 9, 10, 11, 12] }
    const savedTargets = () => loadUserRules().ignore_targets?.['Sonarr:item1:1:*']
    const saveOldIgnore = (hashes: string[]) =>
      setExclusion('Sonarr:item1', 1, '', true, [
        { part: '', group: 'Remux', tracker: 'Nyaa', info_hashes: hashes.map(hash => hash.repeat(40)) },
      ])

    test('holds at the first scan after the update, and is saved again with every torrent SeaDex lists', async () => {
      const show = library([splitCandidate('Remux', 6, ['a', 'c', 'd'])])
      show.hold('Show', partlyHeld)
      await show.scan()
      await saveOldIgnore(['c', 'd'])
      await show.scan()
      assert.equal(show.ignored('Show'), 'until_targets_change')
      assert.deepEqual(show.endedLines(), [])
      assert.deepEqual(
        savedTargets()?.map(target => target.info_hashes),
        [['a', 'c', 'd'].map(hash => hash.repeat(40))],
      )

      show.list('Show', [splitCandidate('Remux', 6, ['a', 'c', 'd', 'e'])])
      await show.scan()
      assert.equal(show.ignored('Show'), null, 'From then on an added torrent ends it')
    })

    test('ends when SeaDex replaced one of those torrents', async () => {
      const show = library([splitCandidate('Remux', 6, ['a', 'c', 'd'])])
      show.hold('Show', partlyHeld)
      await show.scan()
      await saveOldIgnore(['c', 'd'])
      show.list('Show', [splitCandidate('Remux', 6, ['a', 'c', 'e'])])
      await show.scan()
      assert.equal(show.ignored('Show'), null)
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    })

    describe("of a movie, with the first movie's torrent of a release that has one per movie", () => {
      const torrents = '0123456789ab'.split('')
      const batch = (hashes: string[]) => [splitCandidate('Batch', 6, hashes)]
      const replaced = (index: number) => batch(torrents.with(index, 'f'))
      const savedHashes = () =>
        loadUserRules().ignore_targets?.['Radarr:item1:0:*']?.flatMap(target => target.info_hashes)
      async function ignoredThirdMovie() {
        const scans = scannedLibrary([{ title: 'Show Part 3', movie: true, releases: batch(torrents) }])
        await scans.scan()
        await setExclusion('Radarr:item1', 0, '', true, [
          { part: '', group: 'Batch', tracker: 'Nyaa', info_hashes: [torrents[0].repeat(40)] },
        ])
        return {
          scan: scans.scan,
          list: (releases: ReleaseCandidate[]) => scans.list('Show Part 3', releases),
          ignored: () => seasonIgnoreKind(scans.season('Show Part 3')) ?? null,
        }
      }

      test("holds, and is saved again with the movie's own torrent", async () => {
        const movie = await ignoredThirdMovie()
        await movie.scan()
        assert.equal(movie.ignored(), 'until_targets_change')
        assert.deepEqual(savedHashes(), [torrents[2].repeat(40)])

        movie.list(replaced(0))
        await movie.scan()
        assert.equal(movie.ignored(), 'until_targets_change', "Another movie's torrent is not this one's target")
        movie.list(replaced(2))
        await movie.scan()
        assert.equal(movie.ignored(), null)
      })

      test('ends when SeaDex no longer lists the saved torrent', async () => {
        const movie = await ignoredThirdMovie()
        movie.list(replaced(0))
        await movie.scan()
        assert.equal(movie.ignored(), null)
      })
    })
  })

  test("a scan of a single title ends that title's ignore and leaves other titles' ignores alone", async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await show.ignoreUntilChanged('Other')
    const replaced = [replacedRemux, encode]
    show.list('Show', replaced)
    show.list('Other', replaced)
    await show.scan({}, { sonarr: [1] })
    assert.equal(show.ignored('Show'), null)
    assert.equal(show.ignored('Other'), 'until_targets_change', 'Other was not assessed')
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    await show.scan()
    assert.equal(show.ignored('Other'), null, 'The next scan that assesses Other ends its ignore')
    assert.deepEqual(show.endedLines(), ['Other: S01 no longer ignored: its target changed'])
  })

  test('an ended ignore comes back as wanted and is announced again, with what changed', async () => {
    const show = library()
    await show.scan()
    assert.deepEqual(
      show.announced().map(result => result.title),
      ['Show', 'Other'],
      'The upgrades are announced once',
    )
    await show.ignoreUntilChanged('Show')
    await show.scan()
    assert.equal(show.announced().length, 0, 'Nothing is announced')
    show.list('Show', [replacedRemux, encode])
    await show.scan()
    assert.deepEqual(
      show.historyChanges().map(change => historyDetails(change).map(({ summary, release }) => [summary, release])),
      [
        [
          ['S01 no longer ignored: its target changed', undefined],
          ['Torrent updated', 'Remux (Nyaa)'],
        ],
      ],
      'History shows what ended it beside what SeaDex changed, each once',
    )
    assert.deepEqual(
      show.announced().map(result => [result.title, result.change_details]),
      [['Show', ['Remux (Nyaa) · Torrent changed']]],
    )
  })

  test('an ignore that ended while Radarr could not be read is announced by the next complete scan', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [replacedRemux, encode])
    await show.scanWithRadarrDown()
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    assert.deepEqual(show.announced(), [], 'A partial scan sends no notifications')
    await show.scan()
    assert.deepEqual(
      show.announced().map(result => result.title),
      ['Show'],
    )
    await show.scan()
    assert.deepEqual(show.announced(), [])
  })

  test('an ended ignore with no upgrade left announces nothing', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    assert.equal(show.announced().length, 0, 'Nothing is announced')
  })

  test('ends when the season is no longer in the results of its title, and announces nothing', async () => {
    const show = library()
    await show.scan()
    await show.ignoreGoneSeason('Show', 2)
    assert.ok(loadUserRules().exclusions.includes('Sonarr:item1:2:*'), 'The rule on the gone season is stored')
    await show.scan()
    assert.deepEqual(loadUserRules().exclusions, [], 'No stale rule lingers')
    assert.equal(loadUserRules().ignore_targets, undefined)
    assert.equal(show.announced().length, 0, 'Nothing is announced')
  })

  test('a scan that fails after assessing its titles ends no ignore, and the next scan ends it as usual', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [replacedRemux, encode])
    await show.failedScan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'The failed scan ended nothing')
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
    assert.deepEqual(
      show.announced().map(result => [result.title, result.change_details]),
      [['Show', ['Remux (Nyaa) · Torrent changed']]],
    )
  })

  test('an ignore always never ends', async () => {
    const show = library()
    await show.scan()
    await show.ignoreAlways('Show')
    show.list('Show', [replacedRemux, encode])
    await show.scan()
    await show.scan({ release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, size: 'smallest' } })
    show.list('Show', [])
    await show.scan()
    assert.equal(show.ignored('Show'), 'always')
    assert.deepEqual(show.endedLines(), [])
  })
})
