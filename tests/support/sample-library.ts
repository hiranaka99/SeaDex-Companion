import type { Release, ResultItem } from '../../shared/contracts.js'
import { seasonResult } from './season-result.js'

interface Listing {
  id: number
  episodes: number
  group: string
  size: number
  notes: string
}

const gib = (value: number) => Math.round(value * 1024 ** 3)
const twoDigits = (n: number) => String(n).padStart(2, '0')

function series(id: number, title: string, cover: string) {
  return (season: number, current: string, size: number, ...listings: Listing[]): ResultItem => {
    const split = listings.length > 1
    const releases: Release[] = []
    let first = 1
    const episodes = listings.reduce((sum, listing) => sum + listing.episodes, 0)
    const parts = listings.map((listing, index) => {
      const key = split ? `Cour ${index + 1}` : ''
      const settled = listing.group === current
      const url = `https://seadex.moe/${listing.id}/`
      const localSize =
        Math.round((gib(size) * (first + listing.episodes - 1)) / episodes) -
        Math.round((gib(size) * (first - 1)) / episodes)
      for (const best of [true, false]) {
        const group = best ? listing.group : settled ? 'Judas' : current
        const bytes = best ? gib(listing.size) : settled ? Math.round(localSize * 0.6) : localSize
        const hash = (listing.id * 10 + Number(best)).toString(16).padStart(40, '0')
        const files = Array.from({ length: listing.episodes }, (_, i) => ({
          name: `[${group}] ${title.replaceAll(':', ' -')} - S${twoDigits(season)}E${twoDigits(first + i)} (1080p).mkv`,
          length: Math.floor((bytes * (i + 1)) / listing.episodes) - Math.floor((bytes * i) / listing.episodes),
        }))
        releases.push({
          kind: best ? 'best' : 'alt',
          part: key,
          url,
          releaseGroup: group,
          tracker: 'Nyaa',
          quality: best ? '1080p Blu-ray' : '1080p WEB',
          dual_audio: best,
          tags: [best ? 'HEVC' : 'AVC'],
          size: bytes,
          info_hashes: [hash],
          torrent_files: [{ hash, files }],
          torrent_available: true,
          target: best,
          ownership: group === current ? 'verified' : 'none',
        })
      }
      first += listing.episodes
      return { key, anilistId: listing.id, url, notes: listing.notes, localSize, holders: [current], settled }
    })
    return seasonResult({
      key: `Sonarr:${id}:${season}`,
      library_key: `Sonarr:item${id}`,
      arr: 'Sonarr',
      group_id: id,
      season,
      title,
      image: `/auth-art/${cover}.webp`,
      anilist_id: listings[0].id,
      status: parts.every(part => part.settled) ? 'best' : 'upgrade',
      match_status: 'matched',
      local_size: gib(size),
      best_group: [...new Set(listings.map(listing => listing.group))].join(' + '),
      best_size: listings.reduce((sum, listing) => sum + gib(listing.size), 0),
      notes: listings.map(listing => listing.notes).join('\n'),
      url: parts[0].url,
      precise_part_ownership: true,
      parts,
      releases,
    })
  }
}

const beastars = series(107660, 'BEASTARS', 'beastars')
const horimiya = series(163132, 'Horimiya: The Missing Pieces', 'horimiya')
const reZero = series(21355, 'Re:ZERO − Starting Life in Another World', 'rezero')
const spy = series(140960, 'SPY × FAMILY', 'spy-family')
const slime = series(101280, 'That Time I Got Reincarnated as a Slime', 'slime')
const tomo = series(151806, 'Tomo-chan Is a Girl!', 'tomo')

export const sampleLibrary = [
  beastars(1, 'Dae', 13.2, {
    id: 107660,
    episodes: 12,
    group: 'Dae',
    size: 13.2,
    notes: 'Dae includes both audio tracks. The smaller WEB release has Japanese audio only.',
  }),
  beastars(2, 'EMBER', 11.4, {
    id: 114194,
    episodes: 12,
    group: 'Dae',
    size: 15.8,
    notes: 'Dae uses the Blu-ray video for all 12 episodes. Choose EMBER for a smaller download.',
  }),
  horimiya(1, 'Erai-raws', 13.5, {
    id: 163132,
    episodes: 13,
    group: 'MTBB',
    size: 21.8,
    notes: 'This batch covers all 13 episodes of The Missing Pieces. It does not include the original series.',
  }),
  reZero(1, 'SCY', 28, {
    id: 21355,
    episodes: 25,
    group: 'SCY',
    size: 28,
    notes: 'SCY follows the original 25-episode order. Check your episode numbering if you use the director’s cut.',
  }),
  reZero(
    2,
    'SubsPlease',
    30,
    { id: 108632, episodes: 13, group: 'SCY', size: 18.5, notes: 'Episodes 1–13 include the extended premiere.' },
    {
      id: 119661,
      episodes: 12,
      group: 'SCY',
      size: 15.5,
      notes: 'Episodes 14–25 continue the same season numbering. Use both batches for the complete season.',
    },
  ),
  spy(
    1,
    'EMBER',
    18,
    {
      id: 140960,
      episodes: 12,
      group: 'EMBER',
      size: 8.64,
      notes: 'The first batch covers episodes 1–12 in Japanese and English.',
    },
    {
      id: 142838,
      episodes: 13,
      group: 'EMBER',
      size: 9.36,
      notes: 'The second batch continues with episodes 13–25. Keep these files in season 1.',
    },
  ),
  spy(2, 'SubsPlease', 9.6, {
    id: 158927,
    episodes: 12,
    group: 'Lulu',
    size: 16.2,
    notes:
      'Lulu pairs the Blu-ray video with Japanese and English audio. SubsPlease is the smaller, Japanese-only option. Both cover all 12 episodes.',
  }),
  slime(1, 'Baws', 24, {
    id: 101280,
    episodes: 24,
    group: 'Baws',
    size: 24,
    notes: 'The Blu-ray batch covers the main season. The separate OVAs are outside this batch.',
  }),
  slime(
    2,
    'Judas',
    14,
    {
      id: 108511,
      episodes: 12,
      group: 'SCY',
      size: 15,
      notes: 'Episodes 1–12 use the Blu-ray source with dual audio.',
    },
    {
      id: 116742,
      episodes: 12,
      group: 'SCY',
      size: 17,
      notes: 'Episodes 13–24 follow the season order. The recap is separate.',
    },
  ),
  slime(3, 'SubsPlease', 22, {
    id: 156822,
    episodes: 24,
    group: 'SCY',
    size: 31,
    notes: 'SCY includes both audio tracks for the full season. The WEB alternative uses less space.',
  }),
  tomo(1, 'Erai-raws', 16.8, {
    id: 151806,
    episodes: 13,
    group: 'Erai-raws',
    size: 16.8,
    notes: 'All 13 episodes are included. Use the AVC alternative for players without HEVC support.',
  }),
]
