import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test } from 'node:test'
import {
  replayCatalog,
  replayFixtureCase,
  replaySplitCatalog,
  seadexCases,
  sonarrEpisodeList,
} from './support/seadex-replay.js'

const run = promisify(execFile)

test("a replay numbers the episodes of each Sonarr season's count in order, with the specials given", async () => {
  const { item, assumed } = await replayCatalog([], {
    season: 2,
    seasons: [
      { season: 1, episodes: 2 },
      {
        season: 2,
        episodes: 3,
        specials: [{ title: 'Recap', air_date: '2020-01-01' }, { episode: 4 }],
        parts: [{ alid: 1, episodes: 3 }],
      },
    ],
  })
  assert.deepEqual(item.episodes, [
    { season: 0, episode: 1, title: 'Recap', air_date: '2020-01-01' },
    { season: 0, episode: 4 },
    { season: 1, episode: 1, absolute: 1 },
    { season: 1, episode: 2, absolute: 2 },
    { season: 2, episode: 1, absolute: 3 },
    { season: 2, episode: 2, absolute: 4 },
    { season: 2, episode: 3, absolute: 5 },
  ])
  assert.deepEqual(Object.keys(item.seasons), ['2'])
  assert.equal(item.seasons[2].episode_count, 3)
  assert.deepEqual(item.seasons[2].episode_numbers, [1, 2, 3])
  assert.deepEqual(assumed, [])
})

test('a replay given a saved Sonarr episode list builds its episodes as the library reader does', async () => {
  const { item, assumed } = await replayCatalog([], {
    season: 1,
    seasons: [{ season: 1, parts: [{ alid: 103275, episodes: 21 }] }],
    sonarrEpisodes: sonarrEpisodeList('fate-grand-order-babylonia-episodes.json'),
  })
  const episodes = item.episodes || []
  assert.deepEqual(
    episodes.filter(episode => episode.season === 1).map(episode => [episode.episode, episode.absolute]),
    Array.from({ length: 21 }, (_, index) => [index + 1, index + 5]),
  )
  assert.deepEqual(
    episodes.find(episode => episode.season === 0 && episode.episode === 5),
    { season: 0, episode: 5, absolute: 4, title: 'Episode 0 Initium Iter', air_date: '2019-08-04' },
  )
  assert.equal(item.seasons[1].episode_count, 21)
  assert.deepEqual(assumed, [])
})

test("a replay not given a season's episode count assumes AniList's and says so", async () => {
  const { item, assumed } = await replayCatalog([], {
    season: 1,
    seasons: [
      {
        season: 1,
        parts: [
          { alid: 1, episodes: 11 },
          { alid: 2, episodes: 12 },
        ],
      },
      { season: 2, episodes: 12 },
    ],
  })
  assert.equal(item.seasons[1].episode_count, 23)
  assert.equal(item.episodes?.find(episode => episode.season === 2 && episode.episode === 1)?.absolute, 24)
  assert.deepEqual(assumed, [1])
})

test('every saved SeaDex fixture case states its Sonarr seasons', async () => {
  for (const fixture of seadexCases())
    for (const replay of fixture.cases) {
      const { assumed } = await replayFixtureCase(fixture, replay)
      assert.deepEqual(assumed, [], `${fixture.fixture} "${replay.name}" assumes seasons ${assumed.join(', ')}`)
    }
})

test('a split replay gives the library item the episodes of every split season', async () => {
  const { item } = await replaySplitCatalog([], { alid: 1, seasons: [2, 1] })
  assert.deepEqual(item.episodes, [
    { season: 1, episode: 1, absolute: 1 },
    { season: 1, episode: 2, absolute: 2 },
    { season: 2, episode: 1, absolute: 3 },
  ])
})

test("a split replay's ranges hold nothing in a season they do not reach", async () => {
  const { item } = await replaySplitCatalog([], { alid: 1, seasons: [2, 2], own: ['Group:1-2'] })
  assert.deepEqual(item.seasons[1].groups_by_episode, { Group: [1, 2] })
  assert.deepEqual([item.seasons[2].groups, item.seasons[2].size], [[], 0])
})

async function replayCommand(...options: string[]): Promise<string> {
  const { stdout } = await run(process.execPath, ['scripts/replay-seadex.mjs', ...options], { windowsHide: true })
  return stdout
}

test("the command-line replay says when it assumed the Sonarr seasons from AniList's", async () => {
  const output = await replayCommand(
    ...['--from', 'tests/fixtures/seadex/valvrave.json', '--alid', '18295', '--episodes', '12', '--season', '2'],
    ...['--other', '1:16668=12'],
  )
  assert.match(output, /^Sonarr seasons assumed from AniList: 1 of 12 episodes, 2 of 12 episodes/m)
})

test('the command-line replay takes the Sonarr seasons as episode counts or a saved Sonarr episode list', async () => {
  const counted = await replayCommand(
    ...['--from', 'tests/fixtures/seadex/valvrave.json', '--alid', '18295', '--episodes', '12', '--season', '2'],
    ...['--other', '1:16668=12', '--sonarr', '12,12'],
  )
  assert.doesNotMatch(counted, /assumed/)
  assert.match(counted, /FFF \(Nyaa\) · Eps 13–24/)
  const babylonia = ['--from', 'tests/fixtures/seadex/fate-grand-order-babylonia.json', '--alid', '103275']
  const saved = await replayCommand(
    ...[...babylonia, '--episodes', '22'],
    ...['--sonarr-episodes', 'tests/fixtures/sonarr/fate-grand-order-babylonia-episodes.json'],
  )
  assert.doesNotMatch(saved, /assumed/)
  assert.match(saved, /hchcsen \(Nyaa\) · whole torrent/)
  const countedBabylonia = await replayCommand(...[...babylonia, '--episodes', '22', '--sonarr', '21'])
  assert.match(countedBabylonia, /hchcsen \(Nyaa\) · Eps 1–21 · 21 files/)
})

test("the command-line replay takes a Radarr movie by its AniList ID and titles and prints the movie's file", async () => {
  const movie = [
    ...['--from', 'tests/fixtures/seadex/movies.json', '--movie', 'Broken Blade 3', '--alid', '9252'],
    ...['--title', 'Break Blade 3: Kyoujin no Ato'],
  ]
  const listed = await replayCommand(...movie, '--files')
  assert.match(listed, /^Movie: Upgrade available · best Lulu$/m)
  assert.match(listed, /Lulu \(Nyaa\) · "\[Lulu\] Break Blade - 03 /)
  assert.match(listed, /^ +\+ \[Lulu\] Break Blade - 03 /m)
  assert.match(listed, /^ +- \[Lulu\] Break Blade - 01 /m)
  const held = await replayCommand(
    ...movie,
    '--own-file',
    '[Lulu] Break Blade - 03 [BD 1080p Hi10 FLAC][Dual-Audio].mkv',
  )
  assert.match(held, /^Movie: Best owned · best Lulu$/m)
})
