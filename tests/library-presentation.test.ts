import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { cardSizeDelta, groupResults, usenetPauseText } from '../frontend/src/utils.js'
import { libraryTitles, libraryUpgradeSummary, libraryView, sortLibraryTitles } from '../frontend/src/library-view.js'
import { displayTimeAgo } from '../frontend/src/datetime.js'
import {
  DEFAULT_LIBRARY_FILTERS,
  libraryFiltersHash,
  parseLibraryFilters,
  type LibraryFilters,
  type LibraryStatusFilter,
} from '../frontend/src/library-filters.js'
import type { LibraryResult, Release, ResultItem } from '../shared/contracts.js'
import { libraryItem, librarySeason, type SeasonFields } from './support/results.js'

const release = (overrides: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1000,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
  ...overrides,
})
const season = (overrides: SeasonFields = {}): LibraryResult =>
  librarySeason({
    key: 'Sonarr:1:1:Example',
    group_id: 1,
    arr: 'Sonarr',
    title: 'Example',
    season: 1,
    status: 'upgrade',
    match_status: 'matched',
    have: ['Old group'],
    local_size: 400,
    best_group: 'Group A',
    best_size: 1000,
    releases: [release()],
    url: null,
    notes: null,
    image: null,
    banner: null,
    anilist_id: 1,
    arr_url: null,
    ...overrides,
  })

test('a card that holds titles of two sources is shown for either source, and lists each title with its own', () => {
  const cards = groupResults([
    season({ library_key: 'Sonarr:item3', arr_url: 'http://sonarr/series/show' }),
    season({ key: 'two', library_key: 'Sonarr:item3', season: 2, arr_url: 'http://sonarr/series/show' }),
    season({ key: 'film', library_key: 'Radarr:item7', arr: 'Radarr', season: 0, title: 'Example film' }),
  ])
  assert.deepEqual(
    cards.map(({ key, source, titles }) => ({
      key,
      source,
      titles: titles.map(title => [title.title, title.source, title.arr_url, title.seasons.map(own => own.season)]),
    })),
    [
      {
        key: '1',
        source: 'Sonarr',
        titles: [
          ['Example', 'Sonarr', 'http://sonarr/series/show', [1, 2]],
          ['Example film', 'Radarr', null, [0]],
        ],
      },
    ],
  )
  const shown = (source: string) =>
    libraryView(libraryTitles(cards), { ...DEFAULT_LIBRARY_FILTERS, source }).groups.map(group => group.key)
  assert.deepEqual([shown('Sonarr'), shown('Radarr'), shown('Sonarr 4K')], [['1'], ['1'], []])
})

const seriesSeason = (season: number, fields: Partial<ResultItem> = {}) =>
  libraryItem({
    key: `Sonarr:1:${season}`,
    library_key: 'Sonarr:item1',
    arr: 'Sonarr',
    title: 'Example series',
    season,
    status: 'best',
    ...fields,
  })

test('unmatched titles of Sonarr and Radarr do not share a card by their name', () => {
  const unmatched = { title: 'Shared title', status: 'missing' as const }
  const cards = groupResults([
    seriesSeason(1, { ...unmatched, key: 'Sonarr:item10:1:missing', library_key: 'Sonarr:item10' }),
    seriesSeason(0, { ...unmatched, key: 'Radarr:item20:0:missing', library_key: 'Radarr:item20', arr: 'Radarr' }),
  ])
  assert.equal(cards.length, 2)
})

test('a card shows the banner and cover of the first season that has one', () => {
  const artwork = (...art: [banner: string | null, image: string | null][]) => {
    const [card] = groupResults(art.map(([banner, image], season) => seriesSeason(season, { banner, image })))
    return [card.banner, card.image]
  }
  assert.deepEqual(artwork([null, 'cover-0'], ['banner-1', 'cover-1'], ['banner-2', 'cover-2']), [
    'banner-1',
    'cover-0',
  ])
  assert.deepEqual(artwork([null, null], ['banner-1', 'cover-1']), ['banner-1', 'cover-1'])
  assert.deepEqual(artwork([null, null], [null, null]), [null, null])
})

test('a card counts the upgrade of a season only partly on SeaDex in its size change', () => {
  const [card] = groupResults([
    seriesSeason(1, { status: 'partial', upgrade_available: true, local_size: 100, best_size: 175 }),
    seriesSeason(2, { local_size: 200, best_size: 200 }),
  ])
  assert.equal(cardSizeDelta(card), 75)
})

test('a Usenet search that waits names its providers, the longest wait and whether they are rate limiting', () => {
  const pause = (label: string, rate_limited = true, resume_in_seconds = 30) => ({
    provider: { id: label.toLowerCase(), label },
    resume_in_seconds,
    rate_limited,
  })
  const rateLimiting = (...labels: string[]) => usenetPauseText(labels.map(label => pause(label)))
  assert.equal(usenetPauseText(undefined), null)
  assert.equal(rateLimiting('AnimeTosho'), 'AnimeTosho is rate limiting. Resuming in about 30s.')
  assert.equal(
    usenetPauseText([pause('AnimeTosho'), pause('Indexer One', false, 120)]),
    'AnimeTosho and Indexer One are not responding. Resuming in about 2 min.',
  )
  assert.equal(
    rateLimiting('AnimeTosho', 'AmeNZB', 'Indexer One'),
    'AnimeTosho, AmeNZB and Indexer One are rate limiting. Resuming in about 30s.',
  )
  assert.equal(
    rateLimiting('AnimeTosho', 'AmeNZB', 'Indexer One', 'Indexer Two'),
    'AnimeTosho, AmeNZB and 2 more are rate limiting. Resuming in about 30s.',
    'More than the sidebar has room for are counted',
  )
})

test('the download estimate counts each torrent once and reports unknown sizes', () => {
  const shared = release({ info_hashes: ['b'.repeat(40)], size: 5000 })
  const summary = libraryUpgradeSummary(
    libraryTitles(
      groupResults([
        season({ key: 'one', releases: [shared] }),
        season({ key: 'two', releases: [shared] }),
        season({ key: 'three', releases: [release({ info_hashes: ['c'.repeat(40)], size: 0 })] }),
        season({
          key: 'owned',
          status: 'best',
          have: ['Group A'],
          releases: [release({ info_hashes: ['d'.repeat(40)] })],
        }),
      ]),
    ),
  )
  assert.deepEqual(summary.download, { bytes: 5000, unknown: 1 })
})

const change = (id: string, detected_at: string) => ({
  id,
  detected_at,
  kind: 'best' as const,
  description: `New best release: ${id}`,
})
const titled = (title: string, overrides: SeasonFields = {}) =>
  season({ key: `Sonarr:${title}:1`, group_id: title.length * 100 + title.charCodeAt(0), title, ...overrides })
const titlesOf = (titles: { group: { title: string } }[]) => titles.map(entry => entry.group.title)

test('sorting by latest release change puts the newest unseen change first, then titles A–Z', () => {
  const titles = libraryTitles(
    groupResults([
      titled('Bravo', { unseen_changes: [change('b1', '2026-11-01T10:00:00Z')] }),
      titled('Alpha'),
      titled('Charlie', {
        unseen_changes: [change('c1', '2026-10-01T10:00:00Z'), change('c2', '2026-11-03T10:00:00Z')],
      }),
      titled('Delta', { unseen_changes: [change('d1', '2026-11-01T10:00:00Z')] }),
      titled('Echo', { unseen_changes: [change('e1', 'not a date')] }),
    ]),
  )
  assert.deepEqual(titlesOf(sortLibraryTitles(titles, 'changed', false)), [
    'Charlie',
    'Bravo',
    'Delta',
    'Alpha',
    'Echo',
  ])
  assert.deepEqual(
    titlesOf(sortLibraryTitles(titles, 'title', true)),
    ['Charlie', 'Bravo', 'Delta', 'Alpha', 'Echo'],
    'Unseen changes always lists the latest change first',
  )
  assert.deepEqual(titlesOf(sortLibraryTitles(titles, 'title', false)), ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'])
})

describe('library filters count and narrow the titles in one pass', () => {
  const owned = release({ ownership: 'named' })
  const library = libraryTitles(
    groupResults([
      titled('Akira', { missing_episode_count: 2, unseen_changes: [change('a1', '2026-11-02T10:00:00Z')] }),
      titled('Berserk', { status: 'best', have: ['Group A'], releases: [owned] }),
      titled('Claymore', {
        status: 'missing',
        match_status: 'unmatched',
        unseen_changes: [change('c1', '2026-11-01T10:00:00Z')],
      }),
      titled('Durarara', { status: 'partial', upgrade_available: true, missing_episode_count: 1 }),
      titled('Eden', {
        arr: 'Radarr',
        season: 0,
        status: 'missing',
        releases: [],
        best_group: null,
        unseen_changes: [change('e1', '2026-11-03T10:00:00Z')],
      }),
    ]),
  )
  const view = (filters: Partial<LibraryFilters>) => {
    const chosen = { ...DEFAULT_LIBRARY_FILTERS, ...filters }
    const result = libraryView(sortLibraryTitles(library, chosen.sort, chosen.unseen), chosen)
    return {
      titles: titlesOf(result.titles),
      groups: result.groups.map(group => group.title),
      counts: result.statusCounts,
      episodes: result.episodeCount,
      unseen: titlesOf(result.unseenTitles),
    }
  }
  const counts = (overrides: Partial<Record<LibraryStatusFilter, number>>) => ({
    '': 0,
    review: 0,
    upgrade: 0,
    partial: 0,
    missing: 0,
    best: 0,
    ignored: 0,
    ...overrides,
  })

  test('without filters every title shows, and an upgradable partial title counts under both', () => {
    assert.deepEqual(view({}), {
      titles: ['Claymore', 'Akira', 'Durarara', 'Eden', 'Berserk'],
      groups: ['Claymore', 'Akira', 'Durarara', 'Eden', 'Berserk'],
      counts: counts({ '': 5, review: 1, upgrade: 2, partial: 1, missing: 1, best: 1 }),
      episodes: 2,
      unseen: ['Claymore', 'Akira', 'Eden'],
    })
  })

  test('a status filter narrows the titles and the toggles but not the status counts', () => {
    assert.deepEqual(view({ statusFilter: 'upgrade' }), {
      titles: ['Akira', 'Durarara'],
      groups: ['Akira', 'Durarara'],
      counts: counts({ '': 5, review: 1, upgrade: 2, partial: 1, missing: 1, best: 1 }),
      episodes: 2,
      unseen: ['Akira'],
    })
  })

  test('Episodes missing narrows the status counts and the unseen count', () => {
    assert.deepEqual(view({ episodes: true }), {
      titles: ['Akira', 'Durarara'],
      groups: ['Akira', 'Durarara'],
      counts: counts({ '': 2, upgrade: 2, partial: 1 }),
      episodes: 2,
      unseen: ['Akira'],
    })
  })

  test('Unseen changes lists the latest change first and narrows the episode count', () => {
    assert.deepEqual(view({ unseen: true }), {
      titles: ['Eden', 'Akira', 'Claymore'],
      groups: ['Eden', 'Akira', 'Claymore'],
      counts: counts({ '': 3, review: 1, upgrade: 1, missing: 1 }),
      episodes: 1,
      unseen: ['Eden', 'Akira', 'Claymore'],
    })
  })

  test('source and search narrow everything, search ignoring case and surrounding spaces', () => {
    assert.deepEqual(view({ source: 'Radarr' }), {
      titles: ['Eden'],
      groups: ['Eden'],
      counts: counts({ '': 1, missing: 1 }),
      episodes: 0,
      unseen: ['Eden'],
    })
    assert.deepEqual(view({ search: '  MOVIE ' }).titles, ['Eden'])
    assert.deepEqual(view({ search: 'old GROUP' }).titles, ['Claymore', 'Akira', 'Durarara', 'Eden'])
    assert.deepEqual(
      view({ search: 'durarara', statusFilter: 'best' }).counts,
      counts({ '': 1, upgrade: 1, partial: 1 }),
    )
    assert.deepEqual(view({ search: 'nothing like it' }).titles, [])
    assert.deepEqual(view({ search: '   ' }).titles, ['Claymore', 'Akira', 'Durarara', 'Eden', 'Berserk'])
  })
})

describe('titles whose upgrades are ignored', () => {
  const ignoredUpgrade = { excluded: true, parts: [{ ignored: true }] }
  const owned: SeasonFields = { status: 'best', have: ['Group A'], releases: [release({ ownership: 'named' })] }
  const library = libraryTitles(
    groupResults([
      titled('Akira'),
      titled('To LOVE-Ru', ignoredUpgrade),
      titled('To LOVE-Ru', { key: 'Sonarr:To LOVE-Ru:2', season: 2, ...owned }),
      titled('Horimiya: The Missing Pieces', ignoredUpgrade),
      titled('Berserk', owned),
    ]),
  )
  const view = (statusFilter: LibraryStatusFilter) => {
    const result = libraryView(sortLibraryTitles(library, 'recommended', false), {
      ...DEFAULT_LIBRARY_FILTERS,
      statusFilter,
    })
    return {
      titles: result.titles.map(({ group }) => [group.title, group.titleStatus.kind]),
      counts: result.statusCounts,
    }
  }

  test('read as their other seasons do, or Ignored in a section of their own after every other status', () => {
    assert.deepEqual(view(''), {
      titles: [
        ['Akira', 'upgrade'],
        ['Berserk', 'best'],
        ['To LOVE-Ru', 'best'],
        ['Horimiya: The Missing Pieces', 'ignored'],
      ],
      counts: { '': 4, review: 0, upgrade: 1, partial: 0, missing: 0, best: 2, ignored: 1 },
    })
  })

  test('leave Upgrade available, and the Ignored filter lists the titles that read Ignored', () => {
    assert.deepEqual(view('upgrade').titles, [['Akira', 'upgrade']])
    assert.deepEqual(view('ignored').titles, [['Horimiya: The Missing Pieces', 'ignored']])
  })

  test('promise no size change for an upgrade the user ignored', () => {
    const sizes = Object.fromEntries(library.map(({ group, sizeDelta }) => [group.title, sizeDelta]))
    assert.deepEqual(sizes, { Akira: 600, 'To LOVE-Ru': 0, 'Horimiya: The Missing Pieces': 0, Berserk: 0 })
  })

  test('the Ignored filter survives the URL round trip', () => {
    const filters = { ...DEFAULT_LIBRARY_FILTERS, statusFilter: 'ignored' as const }
    assert.deepEqual(parseLibraryFilters(libraryFiltersHash(filters)), filters)
  })
})

describe('the library summary line', () => {
  const hash = (digit: string) => digit.repeat(40)
  const files = [
    { name: 'Show/E01.mkv', length: 100 },
    { name: 'Show/E02.mkv', length: 200 },
    { name: 'Show/extra.txt', length: 50 },
  ]
  const batch = (selected_files?: string[]) =>
    release({ info_hashes: [hash('b')], size: 350, torrent_files: [{ hash: hash('b'), files }], selected_files })
  const summary = (...results: LibraryResult[]) => libraryUpgradeSummary(libraryTitles(groupResults(results)))

  test('counts each torrent once across titles and seasons, and torrents without a known size', () => {
    assert.deepEqual(
      summary(
        titled('One', { releases: [batch()] }),
        titled('Two', { releases: [batch()] }),
        titled('Two', { key: 'Sonarr:Two:2', season: 2, releases: [batch()] }),
        titled('Three', { releases: [release({ info_hashes: [hash('c')], size: 0 })] }),
        titled('Owned', { status: 'best', have: ['Group A'], releases: [release({ ownership: 'named' })] }),
      ),
      { titles: 3, download: { bytes: 350, unknown: 1 }, growth: 2400 },
    )
  })

  test('titles that fetch different files of one torrent add up to the files they fetch together', () => {
    assert.deepEqual(
      summary(
        titled('One', { releases: [batch(['Show/E01.mkv'])] }),
        titled('Two', { releases: [batch(['./show\\E02.mkv'])] }),
      ).download,
      { bytes: 300, unknown: 0 },
    )
    assert.deepEqual(summary(titled('One', { releases: [batch(['Show/E01.mkv'])] })).download, {
      bytes: 100,
      unknown: 0,
    })
  })

  test('a title whose upgrade is ignored adds nothing', () => {
    assert.deepEqual(summary(titled('Ignored', { excluded: true, releases: [batch()] })), {
      titles: 0,
      download: { bytes: 0, unknown: 0 },
      growth: 0,
    })
  })
})

test('library filters survive the URL round trip and ignore anything unrecognised', () => {
  const filters = {
    ...DEFAULT_LIBRARY_FILTERS,
    search: 'Vodes & co',
    statusFilter: 'partial' as const,
    source: 'Sonarr 4K',
    sort: 'size' as const,
    episodes: true,
    unseen: true,
  }
  assert.deepEqual(parseLibraryFilters(libraryFiltersHash(filters)), filters)
  assert.equal(libraryFiltersHash(DEFAULT_LIBRARY_FILTERS), '#anime')
  assert.deepEqual(parseLibraryFilters('#anime?status=nonsense&sort=random'), DEFAULT_LIBRARY_FILTERS)
  assert.deepEqual(parseLibraryFilters('#history?status=best'), DEFAULT_LIBRARY_FILTERS)
  assert.deepEqual(
    parseLibraryFilters('#anime?hidden=1'),
    DEFAULT_LIBRARY_FILTERS,
    'A bookmark from before hiding was removed opens the normal library',
  )
})

test('the last scan reads as relative time and falls back to the date after a week', () => {
  const now = Date.parse('2026-11-25T12:00:00Z')
  assert.equal(displayTimeAgo('2026-11-25T11:59:40Z', now), 'just now')
  assert.equal(displayTimeAgo('2026-11-25T11:15:00Z', now), '45 min ago')
  assert.equal(displayTimeAgo('2026-11-25T03:00:00Z', now), '9 h ago')
  assert.equal(displayTimeAgo('2026-11-23T12:00:00Z', now), '2 days ago')
  assert.doesNotMatch(displayTimeAgo('2026-10-01T12:00:00Z', now), /ago/)
})
