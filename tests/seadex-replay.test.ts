// Replays of real SeaDex entries. Each fixture, what it holds, and the cases it is replayed in are described in
// tests/fixtures/seadex/cases.json; these tests check what a case's listing means, and seadex-listings.test.ts checks
// that every listing stays as recorded.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ResultItem } from '../shared/contracts.js'
import { isUnmatched, preferencesBlockAPart, seasonAnilistIds } from '../shared/season-parts.js'
import { discordMessageBody } from '../server/notifications.js'
import { episodeRangeLabel } from '../shared/releases.js'
import { wantedParts } from '../shared/download-plan.js'
import { releaseOwnership } from '../shared/release-ownership.js'
import { seasonStatus, upgradeAvailable } from '../shared/season-status.js'
import { WRONG_EPISODES_NOTE, wrongEpisodesNote } from '../shared/episode-order.js'
import { listingViolations } from './support/listing-invariants.js'
import { partListing, replayCase } from './support/seadex-replay.js'
import { seasonResult } from './support/results.js'

/** The one season a case replays, and the listing rules it breaks. */
async function replaySeason(file: string, name: string): Promise<{ result: ResultItem; violations: string[] }> {
  const {
    results: [result],
    violations,
  } = await replayCase(file, name)
  return { result, violations }
}

const listedReleases = (result: ResultItem) =>
  result.releases.map(release => [
    release.part,
    `${release.releaseGroup} (${release.tracker})`,
    episodeRangeLabel(release.selected_files || []),
  ])

const releaseRow = (result: ResultItem, group: string) => {
  const release = result.releases.find(release => release.releaseGroup === group)
  assert.ok(release, `${group} is listed`)
  return release
}

test('replaying the real Dr. STONE catalog lists sam once per cour, each with its own episodes', async () => {
  const { result, violations } = await replaySeason('dr-stone-new-world.json', 'season 3, holding sam')
  assert.deepEqual(violations, [])
  assert.equal(result.status, 'best')
  assert.deepEqual(listedReleases(result), [
    ['Cour 1', 'sam (Nyaa)', 'Eps 1–11'],
    ['Cour 2', 'sam (Nyaa)', 'Eps 12–22'],
  ])
})

test('replaying the real Fate/Zero catalog scopes both Okay-Subs and LYS1TH3A per part with no duplicates', async () => {
  const { result, violations } = await replaySeason('fate-zero.json', 'private trackers, holding Okay-Subs')
  assert.deepEqual(violations, [])
  assert.equal(result.status, 'best')
  assert.deepEqual(listedReleases(result), [
    ['Cour 1', 'Okay-Subs (Nyaa)', 'Eps 1–13'],
    ['Cour 1', 'LYS1TH3A (Nyaa)', 'Eps 1–13'],
    ['Cour 2', 'Okay-Subs (Nyaa)', 'Eps 14–25'],
    ['Cour 2', 'LYS1TH3A (Nyaa)', 'Eps 14–25'],
  ])
})

test('replaying the real Mushoku Tensei catalog cuts Thighs per part, and its second part takes Eris the Goblin Slayer', async () => {
  const { result, violations } = await replaySeason('mushoku-tensei-s1.json', 'season 1')
  assert.deepEqual(violations, [])
  assert.deepEqual(listedReleases(result), [
    ['Cour 1', 'Thighs (Nyaa)', 'Eps 1–11'],
    ['Cour 2', 'Thighs (Nyaa)', 'Eps 12–23'],
  ])
  // Sonarr numbers Eris, `S00E01`, absolute 17, inside the second part's stretch of 12–24.
  assert.deepEqual(
    result.releases.map(release => release.bundled_specials?.map(special => special.title)),
    [undefined, ['Eris the Goblin Slayer']],
  )
})

test("replaying the real Mushoku Tensei Season 2 catalog gives the first part each release's file of Guardian Fitz", async () => {
  const { result, violations } = await replaySeason('mushoku-tensei-s2.json', 'season 2')
  assert.deepEqual(violations, [])
  // TVDB's Season 2 has 24 episodes, AniList's first part a leading episode and 1–12. Sonarr numbers its special "Guardian
  // Fitz" absolute 25, directly before the season's first episode at 26, so it leads the season. MTBB numbers it 00
  // and Diddy files it as `S00E02`; the first part takes either file, and the second part starts at episode 13. The
  // target comes first: compared on the first part's own files, Guardian Fitz among them, Diddy's are the larger.
  assert.deepEqual(
    listedReleases(result).filter(([, group]) => group?.endsWith('(Nyaa)')),
    [
      ['Cour 1', 'Diddy (Nyaa)', 'Eps 1–12'],
      ['Cour 1', 'MTBB (Nyaa)', 'Eps 0–12'],
      ['Cour 2', 'Diddy (Nyaa)', 'Eps 13–24'],
      ['Cour 2', 'MTBB (Nyaa)', 'Eps 13–24'],
    ],
  )
  const diddy = result.releases.find(release => release.part === 'Cour 1' && release.releaseGroup === 'Diddy')
  assert.ok(
    diddy?.selected_files?.some(name => name.includes('S00E02 - Guardian Fitz')),
    "Diddy's Guardian Fitz is the first part's",
  )
})

test('replaying the real Attack on Titan Season 3 catalog reads Lulu\'s "Season 3 - 14" as episode 14', async () => {
  const { result, violations } = await replaySeason('attack-on-titan-s3.json', 'season 3')
  assert.deepEqual(violations, [])
  assert.deepEqual(
    listedReleases(result).filter(([, group]) => group === 'Lulu (Nyaa)'),
    [
      ['Cour 1', 'Lulu (Nyaa)', 'Eps 1–12'],
      ['Cour 2', 'Lulu (Nyaa)', 'Eps 13–22'],
    ],
  )
})

test('replaying the real Stone Ocean catalog cuts RUDY\'s "S05.E01" remux per cour', async () => {
  const { result, violations } = await replaySeason('jojo-stone-ocean.json', 'season 5')
  assert.deepEqual(violations, [])
  assert.deepEqual(
    listedReleases(result).filter(([, group]) => group === 'RUDY (Nyaa)'),
    [
      ['Cour 1', 'RUDY (Nyaa)', 'Eps 1–12'],
      ['Cour 2', 'RUDY (Nyaa)', 'Eps 13–38'],
    ],
  )
})

test('replaying Panty & Stocking Season 2 in DVD order lists NAN0 as not fitting and never targets it', async () => {
  const { result, violations } = await replaySeason('panty-stocking-s2.json', 'DVD order, holding GetItTwisted')
  assert.deepEqual(violations, [])
  const nan0 = releaseRow(result, 'NAN0')
  assert.equal(nan0.kind, 'best')
  assert.equal(nan0.excluded_kind, 'episode_order')
  assert.deepEqual(nan0.episode_misfit, { release_episodes: 30, series_episodes: 13, episode_order: 'dvd' })
  assert.equal(nan0.target, undefined)
  assert.equal(nan0.selected_files, undefined)
  // GetItTwisted fits, but as an alternative it is no target while alternatives are not accepted, as when the
  // preferences exclude SeaDex's best release.
  const twisted = releaseRow(result, 'GetItTwisted')
  assert.equal(twisted.excluded_by, undefined)
  assert.equal(twisted.target, undefined)
  assert.equal(result.best_group, 'NAN0')
  assert.equal(preferencesBlockAPart(result), false)
  assert.equal(upgradeAvailable(result), true)
  assert.deepEqual(wantedParts(result), [])
})

test('replaying Panty & Stocking Season 2 in aired order excludes GetItTwisted and targets NAN0', async () => {
  const { result, violations } = await replaySeason('panty-stocking-s2.json', 'aired order')
  assert.deepEqual(violations, [])
  const twisted = releaseRow(result, 'GetItTwisted')
  assert.equal(twisted.excluded_kind, 'episode_order')
  assert.deepEqual(twisted.episode_misfit, { release_episodes: 13, series_episodes: 30, episode_order: 'official' })
  const nan0 = releaseRow(result, 'NAN0')
  assert.equal(nan0.excluded_by, undefined)
  assert.equal(nan0.target, true)
  assert.equal(episodeRangeLabel(nan0.selected_files || []) ?? 'whole release', 'whole release')
})

test('replaying Panty & Stocking Season 1 in DVD order keeps Underwater as the target', async () => {
  const { result, violations } = await replaySeason('panty-stocking-s1.json', 'DVD order')
  assert.deepEqual(violations, [])
  const underwater = releaseRow(result, 'Underwater')
  assert.equal(underwater.excluded_by, undefined)
  assert.equal(underwater.target, true)
  assert.equal(episodeRangeLabel(underwater.selected_files || []), 'Eps 1–13')
})

test('replaying Panty & Stocking Season 1 in aired order, holding Underwater, says the files are on the wrong episodes', async () => {
  const { result, violations } = await replaySeason(
    'panty-stocking-s1.json',
    'aired order on Sonarr v3, holding Underwater',
  )
  assert.deepEqual(violations, [])
  const underwater = releaseRow(result, 'Underwater')
  assert.equal(underwater.excluded_kind, 'episode_order')
  // Sonarr v3 reports no episode order, so none is named.
  assert.deepEqual(underwater.episode_misfit, { release_episodes: 13, series_episodes: 26 })
  assert.equal(underwater.target, undefined)
  assert.equal(wrongEpisodesNote(underwater), WRONG_EPISODES_NOTE)
  assert.deepEqual(wantedParts(result), [])
})

test('the listing rules catch a release excluded for its episode order that is targeted or selects files', async () => {
  const { result } = await replaySeason('panty-stocking-s2.json', 'DVD order, holding GetItTwisted')
  const broken: ResultItem = {
    ...result,
    releases: result.releases.map(release =>
      release.releaseGroup === 'NAN0' ? { ...release, target: true, selected_files: ['a.mkv'] } : release,
    ),
  }
  assert.deepEqual(listingViolations(broken), [
    "NAN0 (Nyaa) is the target of the season, although it does not fit the series' episode order",
    "NAN0 (Nyaa) selects files to download, although it does not fit the series' episode order",
  ])
})

// Darkness 2nd holds 14 episodes to AniList's 12, and its files say "Darkness 2nd" where AniList says "Darkness 2".
test('replaying the real To LOVE-Ru catalog selects only the files of the season’s own series from a multi-series release', async () => {
  const holomux = (result: ResultItem) => result.releases.find(release => release.tracker === 'Nyaa')!
  const seasons = [
    { name: 'season 1', episodes: 26, series: 'To LOVE-Ru' },
    { name: 'season 3', episodes: 12, series: 'To LOVE-Ru Darkness' },
    { name: 'season 4', episodes: 14, series: 'To LOVE-Ru Darkness 2nd' },
  ]
  for (const { name, episodes, series } of seasons) {
    const { result, violations } = await replaySeason('to-love-ru.json', name)
    assert.deepEqual(violations, [])
    const selected = holomux(result).selected_files || []
    assert.equal(selected.length, episodes, `${name} selects ${selected.length} files`)
    assert.deepEqual(
      selected.filter(file => !new RegExp(`^\\[Holomux\\] ${series} \\d\\d \\[`).test(file)),
      [],
    )
    assert.equal(episodeRangeLabel(selected), `Eps 1–${episodes}`)
  }
})

test('replaying the real Bleach catalog gives each split season its own episodes of one whole release', async () => {
  const seasons = [20, 21, 22, 28, 18, 22, 20, 16]
  const { results, violations } = await replayCase('bleach.json', "TVDB's split seasons, private trackers")
  assert.deepEqual(violations, [])
  let first = 1
  for (const [index, count] of seasons.entries()) {
    const result = results[index]
    // The AB copy of the same encode is listed once with the Nyaa torrent, which can be fetched.
    assert.deepEqual(
      result.releases.map(release => `${release.releaseGroup} (${release.tracker})`),
      ['ASC (Nyaa)'],
    )
    const [asc] = result.releases
    assert.equal(asc.target, true)
    assert.equal(asc.selected_files?.length, count)
    assert.equal(episodeRangeLabel(asc.selected_files || []), `Eps ${first}–${first + count - 1}`)
    assert.deepEqual(asc.whole_release, { seasons: [1, 2, 3, 4, 5, 6, 7, 8], held: [] })
    first += count
  }
  // The later seasons hold episodes 168–366, which no release of the fixture has.
  assert.equal(results.length, 16)
  for (const result of results.slice(8)) assert.equal(result.status, 'uncovered')
})

test('replaying the real D.Gray-man catalog reads episode numbers written between underscores', async () => {
  const { results, violations } = await replayCase('d-gray-man.json', "TVDB's split seasons")
  assert.deepEqual(violations, [])
  assert.deepEqual(
    results.map(result => [result.season, result.status, listedReleases(result)]),
    [
      [1, 'upgrade', [[undefined, 'ParanDark (Nyaa)', 'Eps 1–51']]],
      [2, 'upgrade', [[undefined, 'ParanDark (Nyaa)', 'Eps 52–103']]],
    ],
  )
})

test('replaying the real Mob Psycho 100 catalog reads the episode after the number in the title', async () => {
  const { result, violations } = await replaySeason('mob-psycho-100.json', 'season 1')
  assert.deepEqual(violations, [])
  const mtbb = releaseRow(result, 'MTBB')
  const names = (mtbb.torrent_files || []).flatMap(torrent => torrent.files.map(file => file.name))
  assert.equal(episodeRangeLabel(names), 'Eps 1–12')
})

test('replaying the real Mob Psycho 100 II catalog lists the public batch whose only season label is an S00 special', async () => {
  const { result, violations } = await replaySeason('mob-psycho-100.json', 'season 2')
  assert.deepEqual(violations, [])
  // The Nyaa torrent holds episodes 01–13 without season labels and one special labelled S00E08. It is the season's
  // release, which can be fetched, and the AB copy of the same encode is listed once with it. Sonarr lists the special
  // without an absolute number, so it goes with the season as a bundled special, and the whole torrent is taken.
  const mtbb = releaseRow(result, 'MTBB')
  assert.equal(mtbb.tracker, 'Nyaa')
  assert.equal(mtbb.torrent_available, true)
  assert.equal(result.releases.filter(release => release.releaseGroup === 'MTBB').length, 1)
  assert.equal(mtbb.selected_files, undefined)
  const names = (mtbb.torrent_files || []).flatMap(torrent => torrent.files.map(file => file.name))
  assert.equal(episodeRangeLabel(names), 'Eps 1–13')
  assert.deepEqual(
    mtbb.bundled_specials?.map(special => special.episode),
    [8],
  )
})

test('replaying the real Valvrave catalog gives each season its own stretch of a batch numbered 01–24', async () => {
  // FFF's one torrent holds both seasons in one run, and both seasons' entries list it.
  const fff = (result: ResultItem) => listedReleases(result).filter(([, group]) => group?.startsWith('FFF'))
  const first = await replaySeason('valvrave.json', 'season 1')
  assert.deepEqual(first.violations, [])
  assert.deepEqual(fff(first.result), [[undefined, 'FFF (Nyaa)', 'Eps 1–12']])
  // The second season takes the episodes its AB copy holds, so both are listed as the one release they are.
  const second = await replaySeason('valvrave.json', 'season 2')
  assert.deepEqual(second.violations, [])
  assert.deepEqual(fff(second.result), [[undefined, 'FFF (Nyaa)', 'Eps 13–24']])
})

test("replaying the real Fairy gone catalog cuts a batch labelled S01E01–S01E24 per cour of TVDB's one season", async () => {
  // Both AniList entries list hchcsen's batch, and TVDB keeps them as one season of 24.
  const { result, violations } = await replaySeason('fairy-gone.json', 'season 1')
  assert.deepEqual(violations, [])
  assert.deepEqual(listedReleases(result), [
    ['Cour 1', 'hchcsen (Nyaa)', 'Eps 1–12'],
    ['Cour 2', 'hchcsen (Nyaa)', 'Eps 13–24'],
  ])
  assert.deepEqual(
    result.releases.map(release => release.target),
    [true, true],
  )
})

test('replaying a whole title aligns each of its TVDB seasons with its own AniList entries', async () => {
  const seasons = async (file: string) => {
    const { results, violations } = await replayCase(file, 'every season')
    assert.deepEqual(violations, [], file)
    return results.map(result => [result.season, isUnmatched(result) ? [] : seasonAnilistIds(result)])
  }
  // The four-episode "Signs of a Holy War" takes no season, as TVDB files it among the specials.
  assert.deepEqual(await seasons('seven-deadly-sins.json'), [
    [1, [20789]],
    [2, [99539]],
    [3, [108928]],
    [4, [116752]],
  ])
  // "Season 2 Part 2" is a season of its own on TVDB, though the chain groups it with season 2.
  assert.deepEqual(await seasons('tokyo-revengers.json'), [
    [1, [120120]],
    [2, [142853]],
    [3, [163329]],
    [4, [178083]],
  ])
  // Fumoffu, TVDB's season 2, is outside the chain: it asks for a match, and the seasons after it keep theirs.
  assert.deepEqual(await seasons('full-metal-panic.json'), [
    [1, [71]],
    [2, []],
    [3, [73]],
    [4, [21451]],
  ])
  // 13 + 13 episodes for a season of 25 with the prologue directly before it: both entries share the season.
  assert.deepEqual(await seasons('tales-of-zestiria.json'), [[1, [21221, 97645]]])
})

test("a listing names each unavailable part's reason as results always listed it, then the settled parts", () => {
  const listing = partListing(
    seasonResult({
      season: 2,
      parts: [
        { key: 'Cour 1', outcome: 'outside_preferences' },
        { key: 'Cour 2', outcome: 'not_listed' },
        { key: 'Cour 3', settled: true },
        { key: 'Cour 4', outcome: 'private_only' },
        { key: 'Cour 5', outcome: 'none_in_scope' },
        { key: 'Cour 6', outcome: 'no_releases' },
        { key: 'Cour 7', settled: true },
      ],
    }),
  )
  assert.deepEqual(listing, [
    '  Cour 2: Not listed on SeaDex',
    '  Cour 4: No release on a public tracker',
    '  Cour 5: No release candidates available',
    '  Cour 6: No releases available on SeaDex',
    '  Cour 1: No listed release fits your release preferences',
    '  Cour 3: settled',
    '  Cour 7: settled',
  ])
  // The unnamed part is listed by its season tag, or as a movie, when unavailable, and as the season when settled.
  assert.deepEqual(partListing(seasonResult({ season: 2, parts: [{ outcome: 'not_listed' }] })), [
    '  S02: Not listed on SeaDex',
  ])
  assert.deepEqual(partListing(seasonResult({ season: 0, parts: [{ outcome: 'no_releases' }] })), [
    '  Movie: No releases available on SeaDex',
  ])
  assert.deepEqual(partListing(seasonResult({ season: 1, parts: [{ settled: true }] })), ['  Season: settled'])
  // A split season's part with no releases in its scope reads as one SeaDex lists none for.
  assert.deepEqual(
    partListing(seasonResult({ season: 1, split_seasons: [1, 2], parts: [{ outcome: 'none_in_scope' }] })),
    ['  S01: No releases available on SeaDex'],
  )
})

test('replaying the real Black Clover catalog settles the season from CloverKnights for 1–51 and iAHD past them', async () => {
  const { result, violations } = await replaySeason(
    'black-clover.json',
    'holding CloverKnights for 1–51 and iAHD for 52–170',
  )
  assert.deepEqual(violations, [])
  assert.equal(seasonStatus(result).kind, 'best')
  assert.equal(upgradeAvailable(result), false)
  assert.deepEqual(wantedParts(result), [])
  assert.equal(releaseOwnership(releaseRow(result, 'CloverKnights')), 'named')
  assert.equal(releaseOwnership(releaseRow(result, 'iAHD')), 'partial')
})

test('replaying the real Black Clover catalog still wants CloverKnights over iAHD for the episodes it covers', async () => {
  for (const name of [
    'holding iAHD for every episode',
    'holding CloverKnights for 1–51 and another group for 52–170',
  ]) {
    const { result, violations } = await replaySeason('black-clover.json', name)
    assert.deepEqual(violations, [])
    assert.equal(seasonStatus(result).kind, 'upgrade', name)
    assert.equal(upgradeAvailable(result), true, name)
  }
})

test('replaying several ranges for one group keeps every range', async () => {
  const { result, violations } = await replaySeason(
    'black-clover.json',
    'holding iAHD in two ranges after CloverKnights',
  )
  assert.deepEqual(violations, [])
  assert.equal(seasonStatus(result).kind, 'best')
  assert.equal(upgradeAvailable(result), false)
})

test('Black Clover wants only the unsettled files of each target and announces the same ranges', async () => {
  for (const [name, expected] of [
    [
      'holding no episodes',
      [
        ['CloverKnights', 'Eps 1–51', 51],
        ['iAHD', 'Eps 52–170', 119],
      ],
    ],
    ['holding iAHD for every episode', [['CloverKnights', 'Eps 1–51', 51]]],
    ['holding CloverKnights for 1–51 and another group for 52–170', [['iAHD', 'Eps 52–170', 119]]],
    ['holding CloverKnights through 40 and iAHD after 51', [['CloverKnights', 'Eps 41–51', 11]]],
  ] as const) {
    const { result, violations } = await replaySeason('black-clover.json', name)
    assert.deepEqual(violations, [], name)
    const groups = wantedParts(result).map(part =>
      part.options.map(({ release }) => [
        release.releaseGroup,
        episodeRangeLabel(release.selected_files ?? []),
        release.selected_files?.length,
      ]),
    )
    assert.deepEqual(
      groups,
      expected.map(row => [row]),
      name,
    )
    assert.ok(
      String(discordMessageBody(result).content).endsWith(
        expected.map(([group, range]) => [group, range].join(' ')).join(', '),
      ),
      name,
    )
  }
})
