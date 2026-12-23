import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AssessmentSettings } from '../server/assessment.js'
import { assessTitle, assessedSeason } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { partOwnership } from '../server/part-ownership.js'
import { normalizeResults } from '../server/result-model.js'
import { wantedParts } from '../shared/download-plan.js'
import { mismatchedGroups, releaseOwned } from '../shared/release-ownership.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import type { ChainEntry, LocalItem, LocalSeason, ReleaseCandidate, SeaDexEntry } from '../server/types.js'

const gb = (count: number) => Math.round(count * 1024 ** 3)
const hash = (letter: string) => letter.repeat(40)
const episodeName = (episode: number, season = 1) =>
  `Show - S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}.mkv`

function candidate(group: string, sizes: number[], extra: Partial<ReleaseCandidate> = {}): ReleaseCandidate {
  return {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p Blu-ray',
    tags: [],
    size: sizes.reduce((sum, size) => sum + size, 0),
    file_count: sizes.length,
    info_hashes: [hash('a')],
    is_best: true,
    source_files: sizes.map((length, index) => ({ name: episodeName(index + 1), length })),
    ...extra,
  }
}

function localSeason(group: string, sizes: number[], firstEpisode = 1): LocalSeason {
  const episodes = sizes.map((_, index) => firstEpisode + index)
  return {
    groups: [group],
    size: sizes.reduce((sum, size) => sum + size, 0),
    episode_numbers: episodes,
    episode_count: episodes.length,
    missing_episode_count: 0,
    groups_by_episode: group ? { [group]: episodes } : {},
    sizes_by_episode: Object.fromEntries(episodes.map((episode, index) => [episode, sizes[index]])),
    files: sizes.map((size, index) => ({ size, episodes: [episodes[index]], group })),
  }
}

const chain = (parts: number[]): ChainEntry[] => [
  {
    season: 1,
    id: 42,
    ids: parts.map((_, index) => 42 + index),
    parts: parts.map((episodeCount, index) => ({ id: 42 + index, episodeCount })),
    episodeCount: parts.reduce((sum, count) => sum + count, 0),
  },
]
const catalog = (entries: Record<number, ReleaseCandidate[]>) =>
  new Map<number, SeaDexEntry>(
    Object.entries(entries).map(([id, candidates]) => [
      Number(id),
      seadexEntry(candidates, { url: `https://seadex.moe/${id}/`, notes: '' }),
    ]),
  )
const settings = (verify: boolean): AssessmentSettings => ({
  preferences: DEFAULT_RELEASE_PREFERENCES,
  verify,
  trackers: 'public',
})

function assess(local: LocalSeason, candidates: ReleaseCandidate[], verify = true) {
  const item: LocalItem = { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local } }
  return assessedSeason(
    assessTitle({
      item,
      chain: chain([local.episode_count || 0]),
      catalog: catalog({ 42: candidates }),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: settings(verify),
    }),
    1,
  )
}

test('files whose sizes match the listed release are verified, and the season is best', () => {
  const sizes = [gb(1.5), gb(1.6), gb(1.4)]
  const result = assess(localSeason('Best', sizes), [candidate('Best', sizes)])
  assert.equal(result.status, 'best')
  assert.equal(result.releases[0].ownership, 'verified')
  assert.deepEqual(mismatchedGroups(result), [])
})

test('the right release group with different file sizes is an upgrade, not the best release', () => {
  const listed = [gb(1.5), gb(1.6), gb(1.4)]
  const result = assess(localSeason('Best', [gb(1.5), gb(1.6), gb(1.3)]), [candidate('Best', listed)])
  assert.equal(result.status, 'upgrade')
  assert.equal(result.releases[0].ownership, 'mismatched')
  assert.equal(releaseOwned(result.releases[0]), false)
  assert.deepEqual(
    wantedParts(result).map(part => part.options.map(option => option.release.releaseGroup)),
    [['Best']],
    'The listed release is offered although its group name is already in the library',
  )
  assert.deepEqual(result.have, ['Best'], 'The library groups stay visible')
})

const CUT_FILES = {
  first: { name: '[Best] Show - 01 [1080p].mkv', length: gb(1.5) },
  plain: { name: '[Best] Show - 02 [1080p].mkv', length: gb(2.9) },
  extended: { name: '[Best] Show - 02 (Extended) [1080p].mkv', length: gb(3.9) },
}
const cutRelease = (files: { name: string; length: number }[], extra: Partial<ReleaseCandidate> = {}) =>
  candidate('Best', [], {
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    source_files: files,
    torrent_files: [{ hash: hash('a'), files }],
    ...extra,
  })

test('either cut of an episode a release holds twice is that release, and a download takes the plain cut', () => {
  const { first, plain, extended } = CUT_FILES
  const listed = cutRelease([first, extended, plain])
  for (const held of [plain, extended]) {
    const result = assess(localSeason('Best', [first.length, held.length]), [listed])
    assert.equal(result.status, 'best', held.name)
    assert.equal(result.releases[0].ownership, 'verified', held.name)
    assert.deepEqual(wantedParts(result), [], held.name)
  }
  const [missing] = assess(localSeason('Other', [gb(1), gb(1)]), [listed]).releases
  assert.deepEqual(missing.selected_files, [first.name, plain.name])
  assert.equal(missing.size, first.length + plain.length)
  assert.deepEqual(missing.cuts, [
    {
      episodes: [2],
      cuts: [
        { file: plain.name, label: 'Standard', size: plain.length },
        { file: extended.name, label: 'Extended', size: extended.length },
      ],
    },
  ])
})

test('a version of an episode its release supersedes stays an upgrade', () => {
  const { first, plain } = CUT_FILES
  const revised = { name: '[Best] Show - 02v2 [1080p].mkv', length: gb(3) }
  const result = assess(localSeason('Best', [first.length, plain.length]), [cutRelease([first, plain, revised])])
  assert.equal(result.status, 'upgrade')
  assert.equal(result.releases[0].ownership, 'mismatched')
})

test('a private release held in its other cut stays listed where only public trackers are', () => {
  const { first, plain, extended } = CUT_FILES
  const held = cutRelease([first, extended, plain], {
    tracker: 'AB',
    info_hashes: [],
    torrent_files: [],
  })
  const result = assess(localSeason('Renamed', [first.length, extended.length]), [held])
  assert.equal(result.status, 'best')
  assert.equal(result.releases[0].ownership, 'verified')
})

test('turning the file check off restores the name-based verdict', () => {
  const result = assess(localSeason('Best', [gb(1), gb(1)]), [candidate('Best', [gb(2), gb(2)])], false)
  assert.equal(result.status, 'best')
  assert.equal(result.releases[0].ownership, 'named')
})

test('matching file sizes prove ownership even when the files carry no release group', () => {
  const sizes = [gb(2), gb(2.1)]
  const unnamed = localSeason('', sizes)
  unnamed.groups = []
  const result = assess(unnamed, [candidate('Best', sizes)])
  assert.equal(result.status, 'best')
  assert.equal(result.releases[0].ownership, 'verified')
  assert.equal(releaseOwned(result.releases[0]), true)
})

test('nothing is concluded without file sizes on both sides', () => {
  const sizes = [gb(2), gb(2.1)]
  const withoutFiles = { ...localSeason('Best', sizes), files: undefined }
  assert.equal(
    assess(withoutFiles, [candidate('Best', [gb(3), gb(3)])]).status,
    'best',
    'Without library file sizes the group name decides',
  )
  const unlisted = candidate('Best', [gb(3), gb(3)], { source_files: [] })
  const result = assess(localSeason('Best', sizes), [unlisted])
  assert.equal(result.status, 'best', 'Without a listed file manifest the group name decides')
  assert.deepEqual(mismatchedGroups(result), [])
})

test("a group's other upload does not stand in for its best release", () => {
  const web = [gb(0.7), gb(0.7)]
  const bluRay = [gb(3), gb(3.1)]
  const candidates = [
    candidate('Group', bluRay),
    candidate('Group', web, { is_best: false, info_hashes: [hash('b')], quality: '1080p Web-DL' }),
  ]
  const result = assess(localSeason('Group', web), candidates)
  assert.equal(result.status, 'upgrade', 'Owning the WEB release is not owning the listed Blu-ray release')
  assert.deepEqual(mismatchedGroups(result), [], 'The WEB release is listed, so the files do not differ from it')
  const [bluRayRelease, webRelease] = result.releases
  assert.equal(releaseOwned(bluRayRelease), false)
  assert.equal(releaseOwned(webRelease), true)
  assert.equal(webRelease.ownership, 'verified')
  assert.deepEqual(
    wantedParts(result).map(part => part.options.map(option => option.release.info_hashes)),
    [[[hash('a')]]],
    'The Blu-ray release is still offered',
  )
})

test('a movie lists every release of a group, and the one the library holds is matched', () => {
  const movieFile = (name: string, length: number) => ({ name, length })
  const megaMTBB = candidate('MegaMTBB', [], {
    info_hashes: [hash('a')],
    size: 14_373_209_872,
    source_files: [movieFile('[MegaMTBB] Movie (2016) (BD 1080p).mkv', 14_373_209_872)],
  })
  const large = candidate('BlackRose', [], {
    info_hashes: [hash('b')],
    size: 13_456_862_370,
    dual_audio: true,
    source_files: [movieFile('Movie.2016.1080p.BluRay.Dual-Audio.x265-BlackRose.mkv', 13_456_862_370)],
  })
  const small = candidate('BlackRose', [], {
    info_hashes: [hash('c')],
    size: 7_222_972_083,
    dual_audio: true,
    is_best: false,
    source_files: [movieFile('Movie.2016.1080p.BluRay.Dual-Audio.x265-BlackRose.mkv', 7_222_972_083)],
  })
  const local: LocalSeason = {
    groups: ['BlackRose'],
    size: 7_222_972_083,
    files: [{ size: 7_222_972_083, episodes: [], group: 'BlackRose' }],
  }
  const assessMovie = (accept_alternatives: boolean) =>
    assessedSeason(
      assessTitle({
        item: { arr: 'Radarr', id: 7, title: 'Movie', seasons: { 0: local } },
        chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1 }] }],
        catalog: catalog({ 42: [megaMTBB, large, small] }),
        libraryKey: 'Radarr:item7',
        arrUrl: null,
        settings: {
          preferences: { ...DEFAULT_RELEASE_PREFERENCES, accept_alternatives },
          verify: true,
          trackers: 'public',
        },
      }),
      0,
    )

  const result = assessMovie(false)
  assert.deepEqual(
    result.releases.map(release => [release.kind, release.releaseGroup, release.size, release.ownership]),
    [
      ['best', 'MegaMTBB', 14_373_209_872, undefined],
      ['best', 'BlackRose', 13_456_862_370, 'sibling'],
      ['alt', 'BlackRose', 7_222_972_083, 'verified'],
    ],
  )
  assert.equal(result.status, 'upgrade', 'The alternative release does not settle the movie by default')
  assert.deepEqual(mismatchedGroups(result), [])
  assert.deepEqual(
    result.releases.map(release => releaseOwned(release)),
    [false, false, true],
  )
  assert.deepEqual(
    wantedParts(result).map(part => part.options.map(option => option.release.size)),
    [[14_373_209_872, 13_456_862_370]],
  )
  const [saved] = normalizeResults(JSON.parse(JSON.stringify([result])))
  assert.equal(saved.releases.length, 3, 'Reloading keeps both BlackRose releases')
  assert.equal(saved.releases[2].ownership, 'verified')

  const accepting = assessMovie(true)
  assert.equal(accepting.status, 'best', 'Accepting alternatives lets the held release settle the movie')
  assert.deepEqual(wantedParts(accepting), [])
})

test("a group's copies of one release on two trackers are listed once", () => {
  const sizes = [gb(1.5), gb(1.6)]
  const privateCopy = candidate('Group', sizes, { tracker: 'AB', info_hashes: ['<redacted>'] })
  const publicCopy = candidate('Group', sizes, { info_hashes: [hash('b')] })
  const result = assess(localSeason('Group', sizes), [privateCopy, publicCopy])
  assert.deepEqual(
    result.releases.map(release => release.tracker),
    ['Nyaa'],
  )
  assert.equal(result.status, 'best')
})

test('a season of a public batch and its private season copy are listed once', () => {
  const sizes = [gb(1.5), gb(1.6)]
  const privateCopy = candidate('Group', sizes, { tracker: 'AB', info_hashes: ['<redacted>'] })
  const batch = candidate('Group', sizes, { info_hashes: [hash('b')], is_best: false })
  batch.source_files!.push({ name: episodeName(1, 2), length: gb(1.7) }, { name: episodeName(2, 2), length: gb(1.8) })
  batch.size += gb(3.5)
  const result = assess(localSeason('Group', sizes), [privateCopy, batch])
  assert.deepEqual(
    result.releases.map(release => [release.tracker, release.selected_files?.length]),
    [['Nyaa', 2]],
  )
  assert.equal(result.releases[0].ownership, 'verified')
  const [saved] = normalizeResults(JSON.parse(JSON.stringify([result])))
  assert.equal(saved.releases.length, 1)
})

test('a private copy without the bonus episode of a public upload is listed once', () => {
  const sizes = [gb(2.8), gb(2.9)]
  const privateCopy = candidate('Group', sizes, { tracker: 'AB', info_hashes: ['<redacted>'] })
  const publicUpload = candidate('Group', sizes, { info_hashes: [hash('b')] })
  publicUpload.source_files!.push({ name: 'Show - OVA.mkv', length: gb(0.8) })
  publicUpload.size += gb(0.8)
  const result = assess(localSeason('Group', sizes), [privateCopy, publicUpload])
  assert.deepEqual(
    result.releases.map(release => release.tracker),
    ['Nyaa'],
  )
  assert.equal(result.releases[0].ownership, 'verified')
  const [saved] = normalizeResults(JSON.parse(JSON.stringify([result])))
  assert.equal(saved.releases.length, 1)
})

test('extras and subtitles in a release never count as episode files', () => {
  const sizes = [gb(2), gb(2) + 1]
  const release = candidate('Best', sizes)
  release.source_files!.push(
    { name: 'Extras/NCOP.mkv', length: 90_000_000 },
    { name: 'Show - S01E01.ass', length: gb(2) + 2 },
  )
  const listed = { release }
  const owned = (local: LocalSeason) =>
    partOwnership(
      { files: local.files, episodeNumbers: [1, 2], wholeSeason: true, named: ['Best'], partial: ['Best'], size: 0 },
      true,
    ).settle({ candidates: [listed], target: listed, isBest: () => true }, { strict: false, acceptAlternatives: false })
  const verified = owned(localSeason('Best', sizes))
  assert.equal(verified.ownership(listed), 'verified')
  assert.equal(verified.settled, true)
  const mismatched = owned(localSeason('Best', [gb(2), gb(2) + 2]))
  assert.equal(mismatched.ownership(listed), 'mismatched')
  assert.equal(mismatched.settled, false)
})

test("in strict mode, holding a group's other best release leaves the target wanted", () => {
  const large = candidate('Group', [gb(3), gb(3.1)])
  const small = candidate('Group', [gb(1), gb(1.1)], { info_hashes: [hash('b')] })
  const item: LocalItem = {
    arr: 'Sonarr',
    id: 1,
    title: 'Show',
    seasons: { 1: localSeason('Group', [gb(1), gb(1.1)]) },
  }
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain([2]),
      catalog: catalog({ 42: [large, small] }),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: { ...settings(true), preferences: { ...DEFAULT_RELEASE_PREFERENCES, strict: true } },
    }),
    1,
  )
  assert.equal(result.status, 'upgrade')
  assert.deepEqual(
    result.releases.map(release => [release.size, releaseOwned(release)]),
    [
      [gb(3) + gb(3.1), false],
      [gb(1) + gb(1.1), true],
    ],
  )
  assert.deepEqual(
    wantedParts(result).map(part => part.options.map(option => option.release.size)),
    [[gb(3) + gb(3.1)]],
    'The target is offered',
  )
})

const ENCODE = [gb(1), gb(1.1), gb(1.2), gb(1.3)]
const REMUX = [gb(5), gb(5.1), gb(5.2), gb(5.3)]

const numbered = (firstEpisode: number, sizes: number[], letter: string) =>
  candidate('Group', sizes, {
    info_hashes: [hash(letter)],
    source_files: sizes.map((length, index) => ({ name: episodeName(firstEpisode + index), length })),
  })

function assessTwoParts(held: number[], parts: [ReleaseCandidate[], ReleaseCandidate[]], strict: boolean) {
  return assessedSeason(
    assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: localSeason('Group', held) } },
      chain: chain([2, 2]),
      catalog: catalog({ 42: parts[0], 43: parts[1] }),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: { ...settings(true), preferences: { ...DEFAULT_RELEASE_PREFERENCES, strict } },
    }),
    1,
  )
}

const wantedSizes = (result: ReturnType<typeof assessTwoParts>) =>
  wantedParts(result).map(part => [part.part, part.options.map(option => option.release.size)])

test("in strict mode, a batch of the targets' group held for every part leaves each part's own target wanted", () => {
  const batch = numbered(1, ENCODE, 'b')
  const parts: [ReleaseCandidate[], ReleaseCandidate[]] = [
    [batch, numbered(1, REMUX.slice(0, 2), 'c')],
    [batch, numbered(3, REMUX.slice(2), 'd')],
  ]
  const strict = assessTwoParts(ENCODE, parts, true)
  assert.equal(strict.status, 'upgrade')
  assert.deepEqual(wantedSizes(strict), [
    ['Cour 1', [gb(5) + gb(5.1)]],
    ['Cour 2', [gb(5.2) + gb(5.3)]],
  ])

  const relaxed = assessTwoParts(ENCODE, parts, false)
  assert.equal(relaxed.status, 'best')
  assert.deepEqual(wantedSizes(relaxed), [])
})

test("in strict mode, a batch that is every part's target settles the season only when the batch itself is held", () => {
  const batch = numbered(1, REMUX, 'b')
  const parts: [ReleaseCandidate[], ReleaseCandidate[]] = [
    [batch, numbered(1, ENCODE.slice(0, 2), 'c')],
    [batch, numbered(3, ENCODE.slice(2), 'd')],
  ]
  const other = assessTwoParts(ENCODE, parts, true)
  assert.equal(other.status, 'upgrade')
  assert.deepEqual(wantedSizes(other), [
    ['Cour 1', [gb(5) + gb(5.1)]],
    ['Cour 2', [gb(5.2) + gb(5.3)]],
  ])
  assert.equal(assessTwoParts(ENCODE, parts, false).status, 'best')

  for (const strict of [true, false]) {
    const held = assessTwoParts(REMUX, parts, strict)
    assert.equal(held.status, 'best')
    assert.deepEqual(wantedSizes(held), [])
  }
})

test('each part is verified against its own episodes', () => {
  const first = [gb(1), gb(1.1)]
  const second = [gb(1.2), gb(1.3)]
  const local = localSeason('Best', [...first, gb(1.2), gb(9)])
  const item: LocalItem = { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local } }
  const partRelease = (sizes: number[], letter: string) => candidate('Best', sizes, { info_hashes: [hash(letter)] })
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain([2, 2]),
      catalog: catalog({ 42: [partRelease(first, 'a')], 43: [partRelease(second, 'b')] }),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: settings(true),
    }),
    1,
  )
  assert.deepEqual(
    result.releases.map(release => [release.part, release.ownership]),
    [
      ['Cour 1', 'verified'],
      ['Cour 2', 'mismatched'],
    ],
  )
  assert.equal(result.status, 'upgrade')
  assert.deepEqual(
    wantedParts(result).map(part => part.part),
    ['Cour 2'],
  )
})

test('a movie is verified by the size of its single file', () => {
  const movie = (size: number): LocalSeason => ({
    groups: ['Best'],
    size,
    files: [{ size, episodes: [], group: 'Best' }],
  })
  const release = candidate('Best', [gb(20)], { source_files: [{ name: 'Movie (2020).mkv', length: gb(20) }] })
  const assessMovie = (local: LocalSeason) =>
    assessedSeason(
      assessTitle({
        item: { arr: 'Radarr', id: 7, title: 'Movie', seasons: { 0: local } },
        chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1 }] }],
        catalog: catalog({ 42: [release] }),
        libraryKey: 'Radarr:item7',
        arrUrl: null,
        settings: settings(true),
      }),
      0,
    )
  assert.equal(assessMovie(movie(gb(20))).status, 'best')
  const different = assessMovie(movie(gb(8)))
  assert.equal(different.status, 'upgrade')
  assert.equal(different.releases[0].ownership, 'mismatched')
})

test('in public-tracker mode, a private release held byte for byte stays listed even without a release group name', () => {
  const sizes = [gb(1.5), gb(1.6)]
  const privateBest = candidate('Priv', sizes, { tracker: 'AB', info_hashes: [] })
  const publicAlt = candidate('Pub', [gb(1), gb(1.1)], { is_best: false, info_hashes: [hash('b')] })
  const unnamedSeason: LocalSeason = { ...localSeason('', sizes), groups: [] }

  const seasonAlone = assess(unnamedSeason, [privateBest])
  assert.equal(seasonAlone.status, 'best')
  assert.equal(seasonAlone.releases[0].ownership, 'verified')

  const seasonWithPublic = assess(unnamedSeason, [privateBest, publicAlt])
  assert.equal(seasonWithPublic.status, 'best')
  assert.deepEqual(wantedParts(seasonWithPublic), [])

  const movieBest = candidate('Priv', [gb(20)], {
    tracker: 'AB',
    info_hashes: [],
    source_files: [{ name: 'Movie (2020).mkv', length: gb(20) }],
  })
  const moviePublic = candidate('Pub', [gb(10)], {
    is_best: false,
    info_hashes: [hash('c')],
    source_files: [{ name: 'Movie (2020).mkv', length: gb(10) }],
  })
  const assessMovie = (local: LocalSeason, candidates: ReleaseCandidate[], verify = true) =>
    assessedSeason(
      assessTitle({
        item: { arr: 'Radarr', id: 7, title: 'Movie', seasons: { 0: local } },
        chain: [
          { season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1, title: 'Movie', titles: ['Movie'] }] },
        ],
        catalog: catalog({ 42: candidates }),
        libraryKey: 'Radarr:item7',
        arrUrl: null,
        settings: settings(verify),
      }),
      0,
    )
  const unnamedMovie: LocalSeason = { groups: [], size: gb(20), files: [{ size: gb(20), episodes: [], group: '' }] }

  const movieAlone = assessMovie(unnamedMovie, [movieBest])
  assert.equal(movieAlone.status, 'best')
  assert.equal(movieAlone.releases[0].ownership, 'verified')

  const movieWithPublic = assessMovie(unnamedMovie, [movieBest, moviePublic])
  assert.equal(movieWithPublic.status, 'best')
  assert.deepEqual(wantedParts(movieWithPublic), [])
})

test('in public-tracker mode, a movie whose files differ from a private release is left out like a season', () => {
  const movieBest = candidate('Priv', [gb(20)], {
    tracker: 'AB',
    info_hashes: [],
    source_files: [{ name: 'Movie (2020).mkv', length: gb(20) }],
  })
  const movieAlt = candidate('Priv', [gb(10)], {
    tracker: 'AB',
    info_hashes: [],
    is_best: false,
    quality: '720p Blu-ray',
    source_files: [{ name: 'Movie (2020).mkv', length: gb(10) }],
  })
  const moviePublic = candidate('Pub', [gb(12)], {
    is_best: false,
    info_hashes: [hash('b')],
    source_files: [{ name: 'Movie (2020).mkv', length: gb(12) }],
  })
  const assessMovie = (local: LocalSeason, candidates: ReleaseCandidate[], verify = true, titles = ['Movie']) =>
    assessedSeason(
      assessTitle({
        item: { arr: 'Radarr', id: 7, title: titles[0], seasons: { 0: local } },
        chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1, title: titles[0], titles }] }],
        catalog: catalog({ 42: candidates }),
        libraryKey: 'Radarr:item7',
        arrUrl: null,
        settings: settings(verify),
      }),
      0,
    )
  const mismatched: LocalSeason = {
    groups: ['Priv'],
    size: gb(8),
    files: [{ size: gb(8), episodes: [], group: 'Priv' }],
  }

  const alone = assessMovie(mismatched, [movieBest])
  assert.equal(alone.status, 'uncovered')
  assert.equal(alone.parts?.[0].outcome, 'private_only')
  assert.deepEqual(alone.releases, [])

  const withPublic = assessMovie(mismatched, [movieBest, moviePublic])
  assert.equal(withPublic.status, 'upgrade')
  assert.deepEqual(
    withPublic.releases.map(release => release.releaseGroup),
    ['Pub'],
  )

  const unverified = assessMovie(mismatched, [movieBest], false)
  assert.equal(unverified.status, 'best')
  assert.equal(unverified.releases[0].ownership, 'named')

  const holdsSibling = assessMovie(
    { groups: ['Priv'], size: gb(10), files: [{ size: gb(10), episodes: [], group: 'Priv' }] },
    [movieBest, movieAlt, moviePublic],
  )
  assert.deepEqual(
    holdsSibling.releases.map(release => [release.releaseGroup, release.quality, release.ownership]),
    [
      ['Pub', '1080p Blu-ray', undefined],
      ['Priv', '720p Blu-ray', 'verified'],
    ],
  )

  const multiMovie = candidate('Priv', [gb(10), gb(12)], {
    tracker: 'AB',
    info_hashes: [],
    source_files: [
      { name: 'Anime - 01.mkv', length: gb(10) },
      { name: 'Anime - 02.mkv', length: gb(12) },
    ],
  })
  const wrongMovie = assessMovie(
    { groups: ['Priv'], size: gb(10), files: [{ size: gb(10), episodes: [], group: 'Priv' }] },
    [multiMovie],
    true,
    ['Anime Part 2'],
  )
  assert.equal(wrongMovie.parts?.[0].outcome, 'private_only')
  const rightMovieUnnamed = assessMovie(
    { groups: [], size: gb(12), files: [{ size: gb(12), episodes: [], group: '' }] },
    [multiMovie],
    true,
    ['Anime Part 2'],
  )
  assert.equal(rightMovieUnnamed.status, 'best')
  assert.equal(rightMovieUnnamed.releases[0].ownership, 'verified')
})

test('verification survives saving and reloading results', () => {
  const sizes = [gb(1), gb(1) + 5]
  const verified = assess(localSeason('Best', sizes), [candidate('Best', sizes)])
  const mismatched = assess(localSeason('Best', [gb(1), gb(1) + 9]), [candidate('Best', sizes)])
  const [savedVerified, savedMismatched] = normalizeResults(JSON.parse(JSON.stringify([verified, mismatched])))
  assert.equal(savedVerified.releases[0].ownership, 'verified')
  assert.deepEqual(
    savedVerified.parts?.filter(part => part.settled).map(part => part.label),
    [''],
  )
  assert.equal(savedMismatched.releases[0].ownership, 'mismatched')
  assert.deepEqual(
    savedMismatched.parts?.filter(part => part.settled).map(part => part.label),
    [],
  )
  assert.equal(releaseOwned(savedMismatched.releases[0]), false)
  assert.deepEqual(
    normalizeResults([savedVerified, savedMismatched]),
    [savedVerified, savedMismatched],
    'Normalization stays idempotent',
  )
})
