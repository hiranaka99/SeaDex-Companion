import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LocalSeason, ReleaseCandidate, ResultItem } from '../server/types.js'
import type { Release } from '../shared/contracts.js'
import { assessTitle, assessedSeason, DEFAULT_ASSESSMENT } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { resultFinder } from '../shared/ids.js'

const GB = 1024 ** 3

let created = 0
function release(group: string, names: string[], length = GB): ReleaseCandidate {
  const files = names.map((name, index) => ({ name, length: length + index }))
  const hash = (++created).toString(16).padStart(40, '0')
  return {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    info_hashes: [hash],
    is_best: true,
    source_files: files,
    torrent_files: [{ hash, files }],
  }
}

function assessMovie(
  titles: string[],
  releases: ReleaseCandidate[],
  local: Partial<LocalSeason> = {},
  id = 1,
): ResultItem {
  return assessedSeason(
    assessTitle({
      item: { arr: 'Radarr', id, title: titles[0], seasons: { 0: { groups: [], size: 0, ...local } } },
      chain: [{ season: 1, id: 100, ids: [100], parts: [{ id: 100, episodeCount: 1, titles }] }],
      catalog: new Map([[100, seadexEntry(releases)]]),
      libraryKey: `Radarr:item${id}`,
      arrUrl: null,
      settings: DEFAULT_ASSESSMENT,
    }),
    0,
  )
}

const takes = (listed: Release) => listed.selected_files ?? 'whole torrent'

const takenOf = (titles: string[], names: string[]) => takes(assessMovie(titles, [release('Group', names)]).releases[0])

const episodes = (series: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${series} - ${String(index + 1).padStart(2, '0')}.mkv`)

test('two movies matched to one AniList entry are found apart by their saved keys', () => {
  const releases = [release('Group', ['Date A Bullet.mkv'])]
  const [first, second] = [1, 2].map(id => assessMovie(['Date A Bullet'], releases, {}, id))
  const finder = resultFinder([first, second])
  assert.equal(finder(first.key), first)
  assert.equal(finder(second.key.replace('Group', 'Earlier')), second, 'After a scan changed the best group')
  assert.equal(resultFinder([first])('Radarr:100:0:Group'), first, 'A key saved by 3.8.0 names no movie')
  assert.equal(resultFinder([first])(second.key), first, 'A movie added to Radarr again gets another item')
})

test("a movie without a number takes the only file its series' batch does not number", () => {
  const series = episodes('Anime', 12)
  assert.deepEqual(takenOf(['Anime the Movie'], [...series, 'Anime - The Movie.mkv']), ['Anime - The Movie.mkv'])
  assert.equal(
    takenOf(['Anime the Movie'], [...series, 'Anime - The Movie.mkv', 'Anime - Recap.mkv']),
    'whole torrent',
    'Either unnumbered file could be the movie',
  )
})

test('an unnumbered file is the movie only beside the episodes of its series', () => {
  assert.equal(
    takenOf(['Anime the Movie'], ['Anime - S01E01.mkv', 'Anime - Staff Interview.mkv']),
    'whole torrent',
    'The movie is the numbered file here, so the unnumbered one is something else',
  )
  assert.equal(
    takenOf(['Another Title'], [...episodes('Anime', 12), 'Anime - The Movie.mkv']),
    'whole torrent',
    'No file name carries a word of the title',
  )
})

test('a movie never takes a file named as bonus material, unless its title names it so', () => {
  const titles = ['Eromanga Sensei OVA']
  assert.equal(
    takenOf(titles, [
      'Eromanga-sensei - S00E01 (OVA 01) [BDRip 1920x1080 HEVC FLAC] [Exp] [8BCF0D65].mkv',
      'Eromanga-sensei - S00E02 (OVA 02) [BDRip 1920x1080 HEVC FLAC] [Exp] [DE79AF4C].mkv',
      'Eromanga-sensei OVA (BD menu) [BDRip 1920x1080 HEVC FLAC] [Exp] [D13747CE].mkv',
    ]),
    'whole torrent',
    'The menu is the only file without an episode number',
  )
  const specials = episodes('Anime', 3)
  for (const bonus of ['PV', 'Omake', 'Web Preview', 'BDMenu', 'Credits'])
    assert.equal(takenOf(['Anime OVA'], [...specials, `Anime OVA - ${bonus}.mkv`]), 'whole torrent', bonus)
  assert.deepEqual(takenOf(['Anime: The Interview'], [...specials, 'Anime - The Interview.mkv']), [
    'Anime - The Interview.mkv',
  ])
})

test('a number that a title gives a season, a cour, a volume or a special is not the movie’s', () => {
  const specials = ['Anime - 01.mkv', 'Anime - 02.mkv', 'Anime - 03.mkv']
  for (const title of ['Anime Season 2: Plan!', 'Anime Volume 1', 'Anime Special 2', 'Anime Episode 3'])
    assert.equal(takenOf([title], specials), 'whole torrent', title)
  assert.equal(
    takenOf(['Anime Part 2 - Another Chance', 'Anime Cour 2 - Another Chance'], specials),
    'whole torrent',
    'The other title says what the number counts',
  )
})

test("a number that names the series is not the movie's", () => {
  const second = episodes('Anime II', 12)
  assert.equal(takenOf(['Anime II'], second), 'whole torrent', 'The second season has an episode 2 of its own')
  assert.deepEqual(takenOf(['Anime II: Lost Island'], [...second, 'Anime II - OVA.mkv']), ['Anime II - OVA.mkv'])
  assert.equal(takenOf(['Anime II'], ['Anime - S02E01.mkv', 'Anime - S02E02.mkv']), 'whole torrent')
  assert.equal(
    takenOf(
      ['Anime II: Lost Island', 'Anime: Lost Island'],
      ['Anime (2016) - S00E08.mkv', ...episodes('Anime S2', 13)],
    ),
    'whole torrent',
    "The special beside the season's episodes carries no season number",
  )
  assert.deepEqual(takenOf(['Anime Part 2'], ['Anime - S01E01.mkv', 'Anime - S01E02.mkv']), ['Anime - S01E02.mkv'])
})

test('a series number written with dots or underscores is the series’, not the movie’s', () => {
  const batch = (series: string) =>
    ['Virgin.Flush', 'Virgin.Blood', 'Virgin.Dream'].map(
      (title, index) => `${series}S01E0${index + 1}.${title}.1080p.BluRay.REMUX.AVC.FLAC.2.0-NAN0.mkv`,
    )
  const titles = ['Tekkaman Blade II', 'Uchuu no Kishi Tekkaman Blade II']
  for (const series of ['Tekkaman Blade II ', 'Tekkaman.Blade.II.', 'Tekkaman_Blade_II_'])
    assert.equal(takenOf(titles, batch(series)), 'whole torrent', series)
  assert.deepEqual(takenOf(['Anime Part 2'], ['Anime.S01E01.mkv', 'Anime.S01E02.mkv']), ['Anime.S01E02.mkv'])
})

test("a number is the movie's when its titles agree on it, or one names it a part or a first movie", () => {
  const batch = episodes('Anime', 6)
  const third = ['Anime - 03.mkv']
  assert.deepEqual(takenOf(['Anime 3: Scars', 'Anime 3: Kizuato'], batch), third)
  assert.deepEqual(takenOf(['Anime Chapter 3: Scars', 'Anime: Kizuato'], batch), third)
  assert.deepEqual(takenOf(['Anime', 'Anime 1: Mezame'], batch), ['Anime - 01.mkv'])
  assert.equal(
    takenOf(['Anime 3: Scars', 'Anime: Kizuato'], batch),
    'whole torrent',
    'The number may be the season an English title counts',
  )
  assert.equal(takenOf(['Anime Part 2', 'Anime Part 3'], batch), 'whole torrent', 'The titles disagree')
})

test('a movie whose number is in doubt never takes the unnumbered file', () => {
  assert.equal(
    takenOf(
      ['Ghost in the Shell 2: Innocence', 'Innocence'],
      ['Ghost in the Shell.mkv', 'Ghost in the Shell 2.mkv', 'Ghost in the Shell 3.mkv'],
    ),
    'whole torrent',
    'Only one title carries the number, and the unnumbered file is the first movie',
  )
  assert.equal(
    takenOf(
      ['Broken Blade 3', 'Break Blade: Kyoujin no Ato'],
      [...episodes('Break Blade', 3), 'Break Blade - Interview.mkv'],
    ),
    'whole torrent',
  )
  assert.equal(
    takenOf(['Anime Part 2', 'Anime Part 3'], [...episodes('Anime', 3), 'Anime - Interview.mkv']),
    'whole torrent',
    'The titles disagree',
  )
})

test("a movie's pick compares the size of its own file, not of the torrent that holds it", () => {
  const batch = release('Batch', episodes('Anime', 3), 4 * GB)
  const upload = release('Upload', ['Anime - 02.mkv'], 3 * GB)
  const result = assessMovie(['Anime Part 2'], [upload, batch])
  const listed = result.releases.find(row => row.releaseGroup === 'Batch')
  assert.equal(listed?.target, true)
  assert.equal(listed?.size, 4 * GB + 1)
  const smaller = assessMovie(['Anime Part 2'], [upload, release('Batch', episodes('Anime', 3), 2 * GB)])
  assert.equal(smaller.releases.find(row => row.target)?.releaseGroup, 'Upload')
})

test('a release whose files cannot be told apart is taken whole and owned by any of its videos', () => {
  const batch = release('Batch', ['Anime - Red.mkv', 'Anime - Blue.mkv'])
  const held = assessMovie(['Anime the Movie'], [batch], {
    groups: ['Batch'],
    size: GB,
    files: [{ size: GB, episodes: [], group: 'Batch' }],
  })
  assert.equal(takes(held.releases[0]), 'whole torrent')
  assert.equal(held.releases[0].size, 2 * GB + 1)
  assert.equal(held.status, 'best')
})

test('a movie takes only the video of a release with one, not the files beside it', () => {
  const names = ['Anime the Movie.mkv', 'Anime the Movie.ass', 'Fonts/Anime.ttf', 'Commentary.mka']
  const result = assessMovie(['Anime the Movie'], [release('Group', names)])
  assert.deepEqual(takes(result.releases[0]), ['Anime the Movie.mkv'])
  assert.equal(result.releases[0].size, GB)
  assert.equal(takenOf(['Anime the Movie'], ['Anime the Movie.mkv']), 'whole torrent')
})
