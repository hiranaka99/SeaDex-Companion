import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { historyDetails } from '../frontend/src/history.js'
import { reviewIgnores } from '../server/ended-ignores.js'
import { compareScans } from '../server/scan-comparison.js'
import { loadUserRules, setExclusion } from '../server/user-rules.js'
import { ignoreTargets } from '../shared/ignore-targets.js'
import { seasonIgnoreKind } from '../shared/season-parts.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import type { Release, SeaDexRelease } from '../shared/contracts.js'
import type { Config, ReleaseCandidate } from '../server/types.js'
import { seasonResult } from './support/results.js'
import { heldTitle, isolateScans, scannedLibrary, seasonCandidate, splitCandidate } from './support/scanned-library.js'

const remux = seasonCandidate('Remux', 6, 'a')
const encode = seasonCandidate('Encode', 1.5, 'b')

test('a scan reads target ignores once and ends them in assessment and rule order', () => {
  const targets = ignoreTargets({ releases: [{ ...remux, target: true }] }, '')
  const exclusions = ['Sonarr:item1:2:*', 'Sonarr@other:item1:3:Part: 2', 'Sonarr:item10:1:*', 'Sonarr@other:item1:1:*']
  let reads = 0
  const stored = Object.fromEntries([...exclusions, 'Sonarr:item1:1:*'].map(key => [key, targets]))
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

test("an ignored part's ignore names SeaDex only for a change to that part's own releases", () => {
  const listed = (group: string, hash: string): SeaDexRelease => ({
    group,
    tracker: 'Nyaa',
    best: true,
    quality: '',
    tags: [],
    dual_audio: false,
    size: 1,
    torrents: [hash.repeat(40)],
  })
  const row = (part: string, { group, tracker, torrents }: SeaDexRelease): Release => ({
    kind: 'best',
    part,
    releaseGroup: group,
    tracker,
    quality: '',
    tags: [],
    size: 1,
    info_hashes: torrents,
    torrent_available: true,
    target: true,
  })
  const main = listed('Main', 'a')
  const late = listed('Late', 'b')
  const season = (first: SeaDexRelease, second: SeaDexRelease[], targets: SeaDexRelease[]) =>
    seasonResult({
      arr: 'Sonarr',
      library_key: 'Sonarr:item1',
      season: 1,
      releases: [row('Cour 1', first), ...targets.map(target => row('Cour 2', target))],
      parts: [
        { key: 'Cour 1', seadexListing: { releases: [first] } },
        { key: 'Cour 2', seadexListing: { releases: second } },
      ],
    })
  const previous = season(main, [main, late], [main])
  const key = 'Sonarr:item1:1:Cour 2'
  const rules = { mappings: {}, exclusions: [key], ignore_targets: { [key]: ignoreTargets(previous, 'Cour 2') } }
  const reason = (current: typeof previous) =>
    reviewIgnores(compareScans([previous], [current]), rules, [heldTitle(1, 'Show')], () => false).ending.map(
      ({ description }) => description,
    )
  const replaced = listed('Main', 'c')
  assert.deepEqual(reason(season(replaced, [main, late], [main, late])), [
    'Cour 2 no longer ignored: its episodes in Sonarr changed',
  ])
  assert.deepEqual(reason(season(main, [replaced, late], [replaced])), [
    "Cour 2 no longer ignored: SeaDex's target changed",
  ])
})

function library(releases = [remux, encode], settings: Partial<Config> = {}) {
  const scans = scannedLibrary(
    [
      { title: 'Show', releases },
      { title: 'Other', releases: [remux, encode] },
    ],
    settings,
  )
  const ignoreSeason = (title: string, seasonNumber: number) => {
    const result = scans.season(title)
    return setExclusion(result.library_key!, seasonNumber, '', true, ignoreTargets(result, ''))
  }
  return {
    ...scans,
    ignoreUntilChanged: (title: string) => ignoreSeason(title, 1),
    ignoreGoneSeason: ignoreSeason,
    ignoreAlways: (title: string) => setExclusion(scans.season(title).library_key!, 1, '', true),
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
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
  })

  describe('when Sonarr adds an episode that only a listed alternative has', () => {
    const [firstFile] = encode.source_files!
    const longer: ReleaseCandidate = {
      ...encode,
      is_best: false,
      file_count: 13,
      source_files: [...encode.source_files!, { ...firstFile, name: 'Show - S01E13.mkv' }],
    }
    async function ignoredShow(listed: ReleaseCandidate[]) {
      const show = library(listed)
      await show.scan()
      await show.ignoreUntilChanged('Show')
      show.addEpisode('Show')
      return show
    }

    test('ends, and scan history says that the episodes in Sonarr changed', async () => {
      const show = await ignoredShow([remux, longer])
      await show.scan()
      assert.equal(show.ignored('Show'), null, 'The alternative is a second target')
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its episodes in Sonarr changed'])
      assert.deepEqual(
        show.announced().map(result => [result.title, result.change_details]),
        [['Show', undefined]],
        'The notification names no SeaDex change',
      )
    })

    test('says the same when SeaDex lists another release at the same time', async () => {
      const show = await ignoredShow([remux, longer])
      show.list('Show', [remux, longer, seasonCandidate('Dub', 2, 'e', { is_best: false })])
      await show.scan()
      assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its episodes in Sonarr changed'])
    })

    test('names SeaDex when it listed that alternative at the same time', async () => {
      const show = await ignoredShow([remux])
      show.list('Show', [remux, longer])
      await show.scan()
      assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
    })

    test('holds when no listed release has the episode', async () => {
      const show = await ignoredShow([remux, encode])
      await show.scan()
      assert.equal(show.ignored('Show'), 'until_targets_change')
    })
  })

  test('names SeaDex when a new best release outside the preferences leaves the season no target', async () => {
    const alternative = { ...encode, is_best: false }
    const show = library([alternative], {
      release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, max_episode_gb: 3 },
    })
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [alternative, remux])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
  })

  test('ends when the season is no longer matched to its AniList entry, and scan history says so', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.unmatch('Show')
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its AniList match changed'])
  })

  test('names no cause when the ignored target was already gone at the last scan', async () => {
    const show = library()
    await show.scan()
    await setExclusion('Sonarr:item1', 1, '', true, ignoreTargets({ releases: [{ ...encode, target: true }] }, ''))
    await show.scan()
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: its target changed'])
  })

  test("ends when the target's torrent is replaced, such as by a v2", async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
  })

  test('is shown as ended in History beside what SeaDex changed, each once', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scan()
    assert.deepEqual(
      show.historyChanges().map(change => historyDetails(change).map(({ summary, release }) => [summary, release])),
      [
        [
          ["S01 no longer ignored: SeaDex's target changed", undefined],
          ['Torrent updated', 'Remux (Nyaa)'],
        ],
      ],
    )
  })

  test('ends when SeaDex leaves the season no target', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
  })

  test('ends when changed release preferences pick another release, and scan history says so', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await show.scan({ release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, size: 'smallest' } })
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: your preferences now pick another release'])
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
      assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
    }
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
      assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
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
    const replaced = [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode]
    show.list('Show', replaced)
    show.list('Other', replaced)
    await show.scan({}, { sonarrIds: [1] })
    assert.equal(show.ignored('Show'), null)
    assert.equal(show.ignored('Other'), 'until_targets_change', 'Other was not assessed')
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
    await show.scan()
    assert.equal(show.ignored('Other'), null, 'The next scan that assesses Other ends its ignore')
    assert.deepEqual(show.endedLines(), ["Other: S01 no longer ignored: SeaDex's target changed"])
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
    show.list('Show', [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scan()
    assert.deepEqual(
      show.announced().map(result => [result.title, result.change_details]),
      [['Show', ['Remux (Nyaa) · Torrent changed']]],
    )
  })

  test('an ignore that ended while Radarr could not be read is announced by the next complete scan', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.list('Show', [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scanWithRadarrDown()
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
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
    show.list('Show', [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.failedScan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'The failed scan ended nothing')
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
    assert.deepEqual(
      show.announced().map(result => [result.title, result.change_details]),
      [['Show', ['Remux (Nyaa) · Torrent changed']]],
    )
  })

  test('an ignore always never ends', async () => {
    const show = library()
    await show.scan()
    await show.ignoreAlways('Show')
    show.list('Show', [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scan()
    await show.scan({ release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, size: 'smallest' } })
    show.list('Show', [])
    await show.scan()
    assert.equal(show.ignored('Show'), 'always')
    assert.deepEqual(show.endedLines(), [])
  })
})
