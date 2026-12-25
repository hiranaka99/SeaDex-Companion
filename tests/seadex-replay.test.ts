// Replays of real SeaDex entries. Each fixture, what it holds, and the cases it is replayed in are described in
// tests/fixtures/seadex/cases.json; these tests check what a case's listing means, and seadex-listings.test.ts checks
// that every listing stays as recorded.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ResultItem } from '../shared/contracts.js'
import { isUnmatched, preferencesBlockAPart, seasonAnilistIds } from '../shared/season-parts.js'
import type { JsonObject } from '../server/types.js'
import { discordMessageBody } from '../server/notifications.js'
import { VIDEO_FILE, episodeFromFilename, episodeRangeLabel } from '../shared/releases.js'
import { seadexBest } from '../server/catalog.js'
import { listedFiles } from '../server/episode-map.js'
import { estimateDownloads } from '../shared/download-estimate.js'
import { planTorrents, wantedParts } from '../shared/download-plan.js'
import { releaseOwnership } from '../shared/release-ownership.js'
import { seasonStatus, upgradeAvailable } from '../shared/season-status.js'
import { WRONG_EPISODES_NOTE, wrongEpisodesNote } from '../shared/episode-order.js'
import { listingViolations } from './support/listing-invariants.js'
import {
  fixtureItems,
  partListing,
  replayCase,
  replayCatalogTitle,
  replayTitle,
  seadexCases,
  sonarrEpisodeList,
  type ReplayCase,
} from './support/seadex-replay.js'
import { seasonResult } from './support/results.js'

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

test("a download of a season's missing episodes brings its leading episode only with the season's first one", async () => {
  const taken = async (name: string) => {
    const { result, violations } = await replaySeason('mushoku-tensei-s2.json', name)
    assert.deepEqual(violations, [], name)
    const release = result.releases.find(({ part, releaseGroup }) => part === 'Cour 1' && releaseGroup === 'Diddy')
    const files = release?.torrent_files?.flatMap(torrent => torrent.files) ?? []
    const names = release?.selected_files ?? []
    assert.equal(
      release?.size,
      files.reduce((sum, file) => sum + (names.includes(file.name) ? file.length : 0), 0),
    )
    return names.map(file => file.match(/S\d\dE\d\d/)?.[0])
  }
  assert.deepEqual((await taken('season 2, holding Diddy from episode 4')).sort(), [
    'S00E02',
    'S02E01',
    'S02E02',
    'S02E03',
  ])
  assert.deepEqual(
    (await taken('season 2, holding Diddy up to episode 3')).sort(),
    Array.from({ length: 9 }, (_, index) => `S02E${String(index + 4).padStart(2, '0')}`),
  )
})

test('replaying the real Kare Kano catalog takes both files of episode 15 and counts both sizes', async () => {
  const { result, violations } = await replaySeason('kare-kano.json', 'season 1')
  assert.deepEqual(violations, [])
  const [release] = result.releases
  const files = release.torrent_files?.flatMap(torrent => torrent.files) ?? []
  const parts = files.filter(file => file.name.includes('Kare Kano 15 Part'))
  assert.equal(parts.length, 2)
  assert.equal(release.selected_files, undefined, 'the whole torrent is taken')
  assert.equal(
    release.size,
    files.reduce((sum, file) => sum + file.length, 0),
  )
})

test("replaying the real Arpeggio of Blue Steel catalog takes MD's second cut of each lettered episode, as its AB copy does", async () => {
  const { results, violations } = await replayCase('arpeggio.json', 'every season')
  assert.deepEqual(violations, [])
  const release = results[0].releases.find(({ releaseGroup, tracker }) => releaseGroup === 'MD' && tracker === 'Nyaa')
  assert.equal(episodeRangeLabel(release?.selected_files ?? []), 'Eps 1–12')
  assert.deepEqual(
    release?.selected_files?.flatMap(name => name.match(/Blue Steel (\d\d[a-z])/)?.[1] ?? []),
    ['09b', '10b', '12b'],
  )
  assert.deepEqual(
    release?.cuts?.map(({ episodes, cuts }) => [episodes, cuts.map(cut => cut.label)]),
    [9, 10, 12].map(episode => [[episode], ['Cut B', 'Cut A']]),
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

test('replaying the real MM! catalog reads the episode after the dash, not a number stuck to the checksum behind it', async () => {
  const { result, violations } = await replaySeason('mm.json', 'every season')
  assert.deepEqual(violations, [])
  assert.deepEqual(result.parts?.[0].uncovered_episodes ?? [], [])
  const listed = result.releases.filter(release => release.releaseGroup === 'AC')
  assert.deepEqual(
    listed.map(release => [release.tracker, release.selected_files]),
    [
      ['Nyaa', undefined],
      ['AB', undefined],
    ],
    'both uploads hold the twelve episodes and nothing else',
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
  const fff = (result: ResultItem) => listedReleases(result).filter(([, group]) => group?.startsWith('FFF'))
  const first = await replaySeason('valvrave.json', 'season 1')
  assert.deepEqual(first.violations, [])
  assert.deepEqual(fff(first.result), [[undefined, 'FFF (Nyaa)', 'Eps 1–12']])
  const second = await replaySeason('valvrave.json', 'season 2')
  assert.deepEqual(second.violations, [])
  assert.deepEqual(fff(second.result), [[undefined, 'FFF (Nyaa)', 'Eps 13–24']])
})

test("replaying the real Fairy gone catalog cuts a batch labelled S01E01–S01E24 per cour of TVDB's one season", async () => {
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

const replayedSeason = async (file: string, season: number) => {
  const { results, violations } = await replayCase(file, 'every season')
  assert.deepEqual(violations, [], file)
  const result = results.find(found => found.season === season)
  assert.ok(result, `Season ${season} is assessed`)
  return result
}

const selectedNames = (result: ResultItem, group: string, part?: string) => {
  const rows = result.releases.filter(release => release.releaseGroup === group && release.part === part)
  assert.equal(rows.length, 1, `${group} is listed once`)
  return rows[0].selected_files || rows[0].torrent_files?.flatMap(torrent => torrent.files.map(file => file.name)) || []
}

test("replaying the real Bakuman catalog gives each season its own series of Pog42's three", async () => {
  for (const [season, series] of [
    [1, 'Bakuman'],
    [2, 'Bakuman II'],
    [3, 'Bakuman III'],
  ] as const) {
    const files = selectedNames(await replayedSeason('bakuman.json', season), 'Pog42')
    assert.equal(files.length, 25)
    assert.deepEqual(
      files.filter(name => !name.includes(`[Pog42] ${series} - `)),
      [],
    )
  }
})

test("replaying the real Gintama catalog gives Season 10 CBT's S07 files, not Season 9's S06", async () => {
  const labels = (files: string[]) => [...new Set(files.map(name => /S\d\d(?=E)/.exec(name)?.[0]))]
  assert.deepEqual(labels(selectedNames(await replayedSeason('gintama.json', 9), 'CBT')), ['S06'])
  assert.deepEqual(labels(selectedNames(await replayedSeason('gintama.json', 10), 'CBT', 'Cour 1')), ['S07'])
})

test('replaying the real Jormungand catalog gives its second half the Perfect Order files of one torrent', async () => {
  const jormungand = await replayedSeason('jormungand.json', 1)
  for (const group of ['Lulu', 'MK-SCY']) {
    const first = selectedNames(jormungand, group, 'Cour 1')
    const second = selectedNames(jormungand, group, 'Cour 2')
    assert.deepEqual([first.length, second.length], [12, 12])
    assert.ok(first.every(name => name.includes('Jormungand - ')))
    assert.ok(second.every(name => name.includes('Jormungand Perfect Order - ')))
    const trackers = jormungand.releases.flatMap(row =>
      row.releaseGroup === group ? [`${row.part} ${row.tracker}`] : [],
    )
    assert.deepEqual(trackers, ['Cour 1 Nyaa', 'Cour 2 Nyaa'])
  }
})

test('replaying the real Baki catalog takes both halves of a season of 26 that DragsterPS numbers from 1 each', async () => {
  assert.equal(selectedNames(await replayedSeason('baki.json', 1), 'DragsterPS').length, 26)
})

test("replaying the real You're Under Arrest catalog offers the episodes 05–51 of a season of 51", async () => {
  const season = await replayedSeason('youre-under-arrest.json', 1)
  const release = season.releases.find(row => row.releaseGroup === 'sxales' && row.tracker === 'Nyaa')
  assert.equal(release?.excluded_by, undefined)
  assert.equal(release?.selected_files?.length, 47)
})

test("replaying the real Mushishi catalog never places ARC's S02E13–S02E22 on episodes 13–20", async () => {
  const rows = (await replayedSeason('mushishi.json', 2)).releases.filter(row => row.releaseGroup === 'ARC')
  assert.deepEqual(
    rows.flatMap(row => (row.part === 'Cour 2' ? [row.excluded_kind] : [])),
    ['episode_order'],
  )
})

test('replaying the real Daily Lives of High School Boys catalog takes "- 01" beside S01E02–S01E12', async () => {
  const season = await replayedSeason('daily-lives.json', 1)
  assert.equal(season.status, 'upgrade')
  const files = selectedNames(season, 'Animorphs')
  assert.equal(files.length, 12)
  assert.equal(episodeRangeLabel(files), 'Eps 1–12')
})

test("replaying the real SAC_2045 catalog gives the second season Commie's 13–24, numbered on from the first", async () => {
  const season = await replayedSeason('sac-2045.json', 4)
  assert.equal(releaseRow(season, 'Commie').target, true)
  assert.equal(selectedNames(season, 'Commie').length, 12)
})

test("replaying the real Gatchaman Crowds catalog, UnHoly's Season 2 is Best owned without the special before it", async () => {
  const { results } = await replayCase('gatchaman-crowds.json', 'every season, holding UnHoly')
  const season = results[1]
  assert.deepEqual(seasonAnilistIds(season), [20487])
  assert.equal(seasonStatus(season).label, 'Best owned')
})

test('replaying the real Monogatari catalog gives every season the files of its own series', async () => {
  const { results } = await replayCase('monogatari.json', 'every season')
  const taken = results.map(season => {
    const names = releaseRow(season, 'MTBB').selected_files ?? []
    return [seasonAnilistIds(season), names.length, ...new Set(names.map(name => name.replace(/ - \d.*/, '')))]
  })
  assert.deepEqual(taken, [
    [[5081], 0],
    [[11597], 11, '[MTBB] Nisemonogatari'],
    [[17074], 23, '[MTBB] Monogatari Series Second Season'],
    [[21262], 13, '[MTBB] Owarimonogatari S1'],
    [[21745], 7, '[MTBB] Owarimonogatari S2'],
    [[173533], 14, '[MTBB] Monogatari Series Off & Monster Season'],
  ])
})

test("the real Monogatari releases that cut Season 4's double episode in two give it both files, and the season its finale", async () => {
  const [fixture] = seadexCases().filter(({ fixture }) => fixture === 'monogatari.json')
  const [replay] = fixture.cases
  assert.ok('chain' in replay)
  const items = fixtureItems(fixture)
  const catalog = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const { seasons, scopes, violations } = replayCatalogTitle(catalog, {
    chain: replay.chain,
    sonarrEpisodes: sonarrEpisodeList('monogatari-episodes.json'),
    trackers: 'private',
  })
  assert.deepEqual(violations, [])
  const fourth = seasons.find(({ season }) => season === 4)
  assert.ok(fourth)
  const listed = scopes.get(fourth)![0].flatMap(candidate => {
    if (!candidate || candidate.release.episode_misfit) return []
    const { releaseGroup, tracker } = candidate.release
    const placed = (candidate.scope?.episode_files || []).map(({ file, episodes }) => [
      episodeFromFilename(file.name)?.episode,
      ...episodes,
    ])
    return [
      { release: `${releaseGroup} (${tracker})`, placed: placed.sort(([left], [right]) => left! - right!), candidate },
    ]
  })
  assert.deepEqual(listed.map(({ release }) => release).sort(), ['MTBB (AB)', 'MTBB (Nyaa)', 'smol (AB)'])
  for (const { release, placed, candidate } of listed) {
    assert.deepEqual(placed, [[1, 1], ...Array.from({ length: 12 }, (_, index) => [index + 2, index + 1])], release)
    assert.equal(candidate.facts.complete, true, release)
    assert.equal(candidate.facts.file_count, 12, release)
  }
})

test("smol's Monogatari batch of 20 episodes for Seasons 4 and 5 of 19 fits neither", async () => {
  for (const season of [4, 5]) {
    const smol = releaseRow(await replayedSeason('monogatari.json', season), 'smol')
    assert.equal(smol.excluded_kind, 'episode_order')
  }
})

test("replaying the real Re:RISE catalog gives Season 2 the files labelled S02E14–S02E26, Sonarr's absolute numbers", async () => {
  const { results, violations } = await replayCase('build-divers-rerise.json', 'every season')
  assert.deepEqual(violations, [])
  const [first, second] = results
  for (const group of ['hchcsen', 'Headpatter']) {
    assert.equal(releaseRow(first, group).excluded_by, undefined, group)
    assert.equal(releaseRow(second, group).excluded_by, undefined, group)
  }
  assert.equal(episodeRangeLabel(releaseRow(first, 'Headpatter').selected_files ?? []), 'Eps 1–13')
  assert.equal(episodeRangeLabel(releaseRow(second, 'Headpatter').selected_files ?? []), 'Eps 14–26')
  assert.equal(releaseRow(second, 'hchcsen').target, true)
})

test('replaying both Panty & Stocking entries in aired order keeps the 2025 series on Season 2', async () => {
  const cases = seadexCases().filter(({ fixture }) => fixture.startsWith('panty-stocking-'))
  const { results } = await replayTitle(cases.flatMap(fixtureItems), {
    title: 'Panty & Stocking with Garterbelt',
    chain: [
      [{ alid: 8795, episodes: 13, year: 2010, titles: ['Panty & Stocking with Garterbelt'] }],
      [{ alid: 151799, episodes: 13, year: 2025, titles: ['New PANTY & STOCKING with GARTERBELT'] }],
    ],
    sonarrEpisodes: sonarrEpisodeList('panty-stocking-episodes.json'),
    episodeOrder: 'official',
    now: '2026-12-24',
  })
  assert.deepEqual(results.map(seasonAnilistIds), [[8795], [151799]])
  assert.equal(releaseRow(results[0], 'Underwater').excluded_kind, 'episode_order')
  assert.equal(releaseRow(results[1], 'NAN0').target, true)
})

test('replaying the real One Piece catalog lists for Season 1 only the release that holds its episodes', async () => {
  assert.deepEqual(listedReleases(await replayedSeason('one-piece.json', 1)), [[undefined, 'A&C (Nyaa)', 'Eps 1–8']])
})

test("replaying the real Brave Witches catalog takes NH's 01–12 as its AB copy does, not the special it numbers 13", async () => {
  const releases = listedReleases(await replayedSeason('brave-witches.json', 1))
  assert.deepEqual(
    releases.filter(([, name]) => name === 'NH (Nyaa)'),
    [[undefined, 'NH (Nyaa)', 'Eps 1–12']],
  )
})

test("only a copy holding a season's files byte for byte says which of a release's readings is right", async () => {
  const [fixture] = seadexCases().filter(({ fixture }) => fixture === 'brave-witches.json')
  const taken = async (changedBytes: number) => {
    const items = structuredClone(fixtureItems(fixture))
    for (const torrent of items[0].expand.trs) if (torrent.files.length === 12) torrent.files[0].length += changedBytes
    const { results } = await replayTitle(items, {
      chain: [[{ alid: 20454, episodes: 12 }]],
      sonarrEpisodes: sonarrEpisodeList('brave-witches-episodes.json'),
      trackers: 'public',
    })
    return episodeRangeLabel(selectedNames(results[0], 'NH'))
  }
  assert.equal(await taken(0), 'Eps 1–12')
  assert.equal(await taken(1), 'Eps 1–7, 9–13')
})

test("replaying the real Wandering Son catalog takes aro's 10+11 as the one episode Sonarr lists, and 12 as the finale", async () => {
  const [fixture] = seadexCases().filter(({ fixture }) => fixture === 'wandering-son.json')
  const taken = async (uploads: ('Nyaa' | 'AB')[], trackers: 'public' | 'private' = 'private', changedBytes = 0) => {
    const items = structuredClone(fixtureItems(fixture))
    const { expand } = items[0]
    expand.trs = uploads.map(on =>
      expand.trs.find((torrent: JsonObject) => torrent.releaseGroup === 'aro' && torrent.tracker === on),
    )
    for (const { files } of expand.trs) if (files.length === 11) files[0].length += changedBytes
    const { results } = await replayTitle(items, {
      chain: [[{ alid: 8426, episodes: 11 }]],
      sonarrEpisodes: sonarrEpisodeList('wandering-son-episodes.json'),
      trackers,
    })
    return listedReleases(results[0])
  }
  assert.deepEqual(await taken(['AB']), [[undefined, 'aro (AB)', null]], 'it is taken whole')
  const season = [[undefined, 'aro (Nyaa)', 'Eps 1–12']]
  assert.deepEqual(await taken(['Nyaa', 'AB'], 'public'), season)
  assert.deepEqual(await taken(['Nyaa', 'AB']), season, 'both uploads then give the same files')
  assert.deepEqual(
    await taken(['Nyaa']),
    [[undefined, 'aro (Nyaa)', 'Eps 1–11']],
    'no copy says which files are the season',
  )
  assert.deepEqual(await taken(['Nyaa', 'AB'], 'public', 1), [[undefined, 'aro (Nyaa)', 'Eps 1–11']])
})

test("the episodes given for A&C's whole One Piece releases are those of all their files", async () => {
  const items = seadexCases()
    .filter(({ fixture }) => fixture === 'one-piece.json')
    .flatMap(fixtureItems)
  const catalog = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const videos = (catalog.get(21)?.releases || [])
    .filter(release => release.releaseGroup === 'A&C')
    .map(release => listedFiles(release).flatMap(({ name }) => (VIDEO_FILE.test(name) ? [name] : [])))
  assert.deepEqual(
    videos.map(names => [names.length, episodeRangeLabel(names)]),
    [
      [328, 'Eps 131–458'],
      [130, 'Eps 1–130'],
      [195, 'Eps 1–195'],
      [263, 'Eps 196–458'],
    ],
  )
})

test("replaying the real Durarara!! catalog takes Drag's 01–24, counted past the special it files as 12.5", async () => {
  const files = selectedNames(await replayedSeason('durarara.json', 1), 'Drag')
  assert.equal(episodeRangeLabel(files), 'Eps 1–24')
})

test('replaying a whole title aligns each of its TVDB seasons with its own AniList entries', async () => {
  const seasons = async (file: string) => {
    const { results, violations } = await replayCase(file, 'every season')
    assert.deepEqual(violations, [], file)
    return results.map(result => [result.season, isUnmatched(result) ? [] : seasonAnilistIds(result)])
  }
  assert.deepEqual(await seasons('seven-deadly-sins.json'), [
    [1, [20789]],
    [2, [99539]],
    [3, [108928]],
    [4, [116752]],
  ])
  assert.deepEqual(await seasons('tokyo-revengers.json'), [
    [1, [120120]],
    [2, [142853]],
    [3, [163329]],
    [4, [178083]],
  ])
  assert.deepEqual(await seasons('full-metal-panic.json'), [
    [1, [71]],
    [2, []],
    [3, [73]],
    [4, [21451]],
  ])
  assert.deepEqual(await seasons('tales-of-zestiria.json'), [[1, [21221, 97645]]])
  assert.deepEqual(await seasons('fate-unlimited-blade-works.json'), [[1, [19603, 20792]]])
})

test("replaying Unlimited Blade Works places each half's private copy on its own episodes", async () => {
  const fixture = seadexCases().find(({ fixture: file }) => file === 'fate-unlimited-blade-works.json')!
  const { name: _name, ...options } = fixture.cases[0] as Extract<ReplayCase, { chain: unknown }>
  const { seasons, scopes, violations } = await replayTitle(fixtureItems(fixture), {
    ...options,
    sonarrEpisodes: sonarrEpisodeList(options.sonarrEpisodes),
  })
  assert.deepEqual(violations, [])
  const placed = scopes.get(seasons[0])!.map(part =>
    part.flatMap(candidate => {
      if (candidate?.release.tracker !== 'AB') return []
      const files = candidate.scope!.episode_files!.filter(({ episodes }) => episodes.length)
      const [first, last] = [files[0], files.at(-1)!].map(
        ({ file, episodes }) => `${file.name.match(/ - (\S+)/)![1]} as ${episodes.join('+')}`,
      )
      return [[candidate.release.releaseGroup, files.length, first, last]]
    }),
  )
  assert.deepEqual(placed, [
    [
      ['FateSucks', 12, 'S01E01 as 1', 'S01E12 as 12'],
      ['Arid', 12, '01 as 1', '12 as 12'],
    ],
    [
      ['FateSucks', 13, 'S02E01 as 13', 'S02E13 as 25'],
      ['Arid', 13, '13 as 13', '25 as 25'],
    ],
  ])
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
  assert.deepEqual(partListing(seasonResult({ season: 2, parts: [{ outcome: 'not_listed' }] })), [
    '  S02: Not listed on SeaDex',
  ])
  assert.deepEqual(partListing(seasonResult({ season: 0, parts: [{ outcome: 'no_releases' }] })), [
    '  Movie: No releases available on SeaDex',
  ])
  assert.deepEqual(partListing(seasonResult({ season: 1, parts: [{ settled: true }] })), ['  Season: settled'])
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

const selectedFiles = (result: ResultItem) =>
  result.releases.map(release => [`${release.releaseGroup} (${release.tracker})`, release.selected_files])

test('replaying the real Hunter x Hunter catalog settles a split season from sam for its first 17 episodes and Vodes past them', async () => {
  const { results, violations } = await replayCase('hunter-x-hunter.json', 'holding sam for 1–75 and Vodes for 76–148')
  assert.deepEqual(violations, [])
  assert.deepEqual(
    results.map(result => [seasonStatus(result).kind, upgradeAvailable(result), wantedParts(result)]),
    results.map(() => ['best', false, []]),
  )
  const [, second, third] = results
  assert.equal(releaseOwnership(releaseRow(second, 'sam')), 'named')
  assert.equal(releaseOwnership(releaseRow(second, 'Vodes')), 'partial')
  assert.deepEqual(
    third.releases.map(release => release.releaseGroup),
    ['Vodes'],
  )
})

test('replaying the real Hunter x Hunter catalog keeps sam settling its episodes when Vodes leads the split season', async () => {
  const { results, violations } = await replayCase(
    'hunter-x-hunter.json',
    'holding sam for 1–75 and Vodes for 76–148, alternatives accepted',
  )
  assert.deepEqual(violations, [])
  assert.deepEqual(
    results[1].releases.map(release => [release.releaseGroup, Boolean(release.target)]),
    [
      ['Vodes', true],
      ['sam', false],
    ],
  )
  for (const result of results) {
    assert.equal(seasonStatus(result).kind, 'best')
    assert.deepEqual(wantedParts(result), [])
  }
})

test('replaying the real Hunter x Hunter catalog gives a split season one target per stretch', async () => {
  const wanted = (result: ResultItem) =>
    result.releases.flatMap(release =>
      release.target && release.episode_selection?.wanted.length
        ? [[release.releaseGroup, episodeRangeLabel(release.selected_files || [])]]
        : [],
    )
  const missing = await replayCase('hunter-x-hunter.json', 'holding no episodes')
  assert.deepEqual(missing.violations, [])
  assert.deepEqual(wanted(missing.results[1]), [
    ['sam', 'Eps 59–75'],
    ['Vodes', 'Eps 76–136'],
  ])
  const vodes = await replayCase('hunter-x-hunter.json', 'holding Vodes past episode 58')
  assert.deepEqual(vodes.violations, [])
  assert.deepEqual(wanted(vodes.results[1]), [['sam', 'Eps 59–75']])
})

test('replaying the real Broken Blade 3 catalog takes the third movie of the torrent that holds all six', async () => {
  const { result, violations } = await replaySeason('movies.json', 'Broken Blade 3')
  assert.deepEqual(violations, [])
  assert.deepEqual(selectedFiles(result), [
    ['Lulu (Nyaa)', ['[Lulu] Break Blade - 03 [BD 1080p Hi10 FLAC][Dual-Audio].mkv']],
  ])
  assert.equal(result.best_size, 4_086_336_389)
})

test("a review of Broken Blade 3 sends the client the third movie's file and counts its size alone", async () => {
  const { result } = await replaySeason('movies.json', 'Broken Blade 3')
  const selections = [{ release: result.releases[0], category: 'movies' }]
  assert.deepEqual(
    planTorrents(selections).map(torrent => torrent.selectedFiles),
    [['[Lulu] Break Blade - 03 [BD 1080p Hi10 FLAC][Dual-Audio].mkv']],
  )
  const estimate = estimateDownloads(selections)
  assert.equal(estimate.new_bytes, 4_086_336_389)
  assert.equal(estimate.selected_file_count, 1)
})

test("a library owns Broken Blade 3 by that movie's file, not by another movie of the same torrent", async () => {
  const held = (await replaySeason('movies.json', 'Broken Blade 3, held')).result
  assert.equal(held.status, 'best')
  assert.equal(held.releases[0].ownership, 'verified')
  const first = (await replaySeason('movies.json', 'Broken Blade 3, holding the first movie')).result
  assert.equal(first.status, 'upgrade')
  assert.equal(first.releases[0].ownership, 'mismatched')
})

test('replaying the real Venus Wars catalog takes the movie, not a numbered special feature', async () => {
  const { result, violations } = await replaySeason('movies.json', 'Venus Wars')
  assert.deepEqual(violations, [])
  assert.deepEqual(selectedFiles(result), [
    ['Iznjie Biznjie (Nyaa)', ['Venus Wars v2 [BD.1080p] [Iznjie Biznjie] [0C80FB68].mkv']],
  ])
})

test('replaying the real Garden of Sinners 3 catalog takes the third chapter', async () => {
  const { result, violations } = await replaySeason('movies.json', 'The Garden of Sinners 3')
  assert.deepEqual(violations, [])
  assert.deepEqual(selectedFiles(result), [
    ['Reza (Nyaa)', ['[Reza] The Garden of Sinners - Chapter 3 ever cry, never life. (Remaining Sense of Pain).mkv']],
  ])
})

test("replaying the real Kizumonogatari Part 2 catalog takes its own file, not another series' episode", async () => {
  const { result, violations } = await replaySeason('movies.json', 'Kizumonogatari Part 2')
  assert.deepEqual(violations, [])
  assert.deepEqual(selectedFiles(result), [
    ['smol (Nyaa)', ['[smol] Monogatari - S09E02 - Kizumonogatari (BD 1080p 1920x816 HEVC Opus) [0D8C4E85].mkv']],
    ['MTBB (Nyaa)', ['[MTBB] Kizumonogatari - 02 [6370AE37].mkv']],
  ])
})

test("replaying the real Pop in Q catalog takes a release whole when several of its files fit the movie's title", async () => {
  const { result, violations } = await replaySeason('movies.json', 'Pop in Q')
  assert.deepEqual(violations, [])
  assert.deepEqual(selectedFiles(result), [
    ['npz (Nyaa)', undefined],
    ['SNSbu (Nyaa)', undefined],
  ])
})

test('replaying the real Date A Bullet catalog takes both movies of the entry that covers two', async () => {
  const { result, violations } = await replaySeason('movies.json', 'Date A Bullet')
  assert.deepEqual(violations, [])
  assert.deepEqual(
    selectedFiles(result).map(([, files]) => files),
    result.releases.map(() => undefined),
  )
})

test("a movie takes the one file that fits all its titles, although one title fits the other files' names too", async () => {
  const nichijou = await replaySeason('movies.json', 'Nichijou Episode 0')
  assert.deepEqual(nichijou.violations, [])
  assert.deepEqual(selectedFiles(nichijou.result), [
    ['Datte13 (AnimeTosho)', ['[Datte13] Nichijou ~ My Ordinary Life - S00E01 - Episode 0.mkv']],
  ])
  const corpses = await replaySeason('movies.json', 'The Empire of Corpses')
  assert.deepEqual(corpses.violations, [])
  assert.deepEqual(selectedFiles(corpses.result), [
    ['727 (Nyaa)', ['Shisha no Teikoku (2015) (The Empire of Corpses) (BD Remux 1080p FLAC Dual Audio) [727].mkv']],
  ])
})
