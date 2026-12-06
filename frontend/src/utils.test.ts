import type { ResultItem } from './types.js'
import { groupResults, cardSizeDelta, usenetPauseText } from './utils.js'

function result(season: number, status: ResultItem['status']): ResultItem {
  return {
    key: `Sonarr:1:${season}:${status}`,
    group_id: 1,
    arr: 'Sonarr',
    title: 'Example series',
    season,
    status,
    have: [],
    local_size: 0,
    best_group: status === 'best' ? 'Example' : null,
    best_size: 0,
    releases: [],
    url: status === 'best' ? 'https://seadex.moe/1/' : null,
    notes: null,
    image: null,
    banner: null,
    anilist_id: season,
    arr_url: null,
  }
}

function expect(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`)
  }
}

const unmatchedCards = groupResults([
  {
    ...result(1, 'missing'),
    key: 'Sonarr:item10:1:missing',
    group_id: null,
    anilist_id: null,
    title: 'Shared title',
    arr: 'Sonarr',
  },
  {
    ...result(0, 'missing'),
    key: 'Radarr:item20:0:missing',
    group_id: null,
    anilist_id: null,
    title: 'Shared title',
    arr: 'Radarr',
  },
])
expect(unmatchedCards.length, 2, 'unmatched Sonarr and Radarr entries do not merge by title')

// The first season (e.g. a Radarr movie, season 0) sorts first and can lack
// an AniList banner while later seasons have one. The card must fall back to
// the first season that actually carries artwork instead of rendering without
// a banner.
function resultWithArt(season: number, banner: string | null, image: string | null): ResultItem {
  return { ...result(season, 'best'), banner, image }
}
const artCard = groupResults([
  resultWithArt(0, null, 'cover-0'),
  resultWithArt(1, 'banner-1', 'cover-1'),
  resultWithArt(2, 'banner-2', 'cover-2'),
])[0]
expect(artCard.banner, 'banner-1', 'card banner falls back to the first season that has one')
expect(artCard.image, 'cover-0', 'card image keeps the first season cover when it exists')
const artlessCard = groupResults([resultWithArt(0, null, null), resultWithArt(1, 'banner-1', 'cover-1')])[0]
expect(artlessCard.image, 'cover-1', 'card image also falls back when the first season has none')
const noArtCard = groupResults([resultWithArt(0, null, null), resultWithArt(1, null, null)])[0]
expect(noArtCard.banner, null, 'cards without any banner stay bannerless')
expect(noArtCard.image, null, 'cards without any cover stay coverless')

const partlyResolvedUpgrade = groupResults([
  { ...result(1, 'partial'), upgrade_available: true, local_size: 100, best_size: 175 },
  { ...result(2, 'best'), local_size: 200, best_size: 200 },
])[0]
expect(cardSizeDelta(partlyResolvedUpgrade), 75, 'library totals include the same partial-season upgrade as cards')

// Pauses name whatever the server reports: a hash indexer or any Prowlarr indexer.
const pause = (label: string, rate_limited = true, resume_in_seconds = 30) => ({
  provider: { id: label.toLowerCase(), label },
  resume_in_seconds,
  rate_limited,
})
expect(usenetPauseText(undefined), null, 'a sweep that waits on nothing has no pause text')
expect(
  usenetPauseText([pause('AnimeTosho')]),
  'AnimeTosho is rate limiting. Resuming in about 30s.',
  'a pause is described with the reported label',
)
expect(
  usenetPauseText([pause('AnimeTosho'), pause('Indexer One', false, 120)]),
  'AnimeTosho and Indexer One are not responding. Resuming in about 2 min.',
  'two pauses report the longer wait',
)
expect(
  usenetPauseText(['AnimeTosho', 'AmeNZB', 'Indexer One'].map(label => pause(label))),
  'AnimeTosho, AmeNZB and Indexer One are rate limiting. Resuming in about 30s.',
  'three pauses are listed by name',
)
expect(
  usenetPauseText(['AnimeTosho', 'AmeNZB', 'Indexer One', 'Indexer Two'].map(label => pause(label))),
  'AnimeTosho, AmeNZB and 2 more are rate limiting. Resuming in about 30s.',
  'more pauses than the sidebar has room for are counted',
)
