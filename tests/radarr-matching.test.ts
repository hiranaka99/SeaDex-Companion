import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAniList } from '../server/anilist.js'
import { seadexBest } from '../server/catalog.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { currentResults } from '../server/current-results.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { createScanService } from '../server/scan.js'
import type { JsonObject } from '../server/types.js'
import { seasonAnilistIds } from '../shared/season-parts.js'
import { metadataPages, parseGraphQL } from './support/anilist.js'
import { seedResults } from './support/results.js'

function anilistEntry(id: number, format: string, seasonYear: number, episodes: number, title: JsonObject): JsonObject {
  return { id, type: 'ANIME', format, seasonYear, episodes, title, relations: { edges: [] } }
}

function seadexItem(alID: number, releaseGroup: string, infoHash: string, files: [string, number][]): JsonObject {
  return {
    alID,
    expand: {
      trs: [
        {
          releaseGroup,
          tracker: 'Nyaa',
          infoHash: infoHash.padEnd(40, '0'),
          isBest: true,
          dualAudio: false,
          url: `https://nyaa.si/view/${alID}`,
          files: files.map(([name, length]) => ({ name, length })),
        },
      ],
    },
  }
}

/** Scans a Radarr library, as Radarr's API answers it, with AniList finding `entries` for any search. */
async function scannedMatches(movies: JsonObject[], entries: JsonObject[], catalog: JsonObject[]) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/api')) return Response.json({ current: 'v3', deprecated: [] })
    if (url.includes('radarr') && /\/movie(?:\?|$)/.test(url)) return Response.json(movies)
    return Response.json([])
  }
  const anilist = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables, pages } = parseGraphQL(init)
      if (variables.t !== undefined) return Response.json({ data: { Page: { media: entries } } })
      return Response.json({ data: metadataPages(pages, id => entries.find(entry => entry.id === id)!) })
    },
  })
  try {
    createScanCoordinator()
    await seedResults([])
    await createScanService({
      seadexBest: () => seadexBest({ loadPage: async () => ({ items: catalog, totalPages: 1 }) }),
      anilist,
      recordReleaseChanges: async () => {},
      autoNotifyNew: async () => 0,
    }).run({ ...DEFAULT_CONFIG, radarr_url: 'http://radarr', radarr_key: 'key' })
    assert.equal(scanCoordinator().statusFields().error, null)
    return Object.fromEntries(
      currentResults().results.map(result => [
        result.library_key,
        [seasonAnilistIds(result)[0], result.releases.find(release => release.target)?.releaseGroup],
      ]),
    )
  } finally {
    globalThis.fetch = originalFetch
    anilist.discard()
  }
}

const movie = (id: number, title: string, year: number, released: string, details: JsonObject): JsonObject => ({
  id,
  title,
  year,
  titleSlug: String(id),
  monitored: true,
  hasFile: false,
  physicalRelease: released,
  ...details,
})

test('two Radarr films of one title each match the AniList entry of their own year', async () => {
  const title = 'The Girl from the Other Side'
  const matches = await scannedMatches(
    [
      movie(1, title, 2019, '2019-09-10T00:00:00Z', {
        tmdbId: 587873,
        originalTitle: 'とつくにの少女',
        alternateTitles: [{ title: 'Totsukuni no Shoujo' }, { title: 'The Girl from the Other Side: Siúil, a Rún' }],
      }),
      movie(2, title, 2023, '2022-03-10T00:00:00Z', {
        tmdbId: 802699,
        originalTitle: 'とつくにの少女',
        alternateTitles: [{ title: 'Totsukuni no Shoujo (2022)' }],
      }),
    ],
    [
      anilistEntry(130550, 'OVA', 2022, 1, {
        romaji: 'Totsukuni no Shoujo (2022)',
        english: 'The Girl from the Other Side',
        native: 'とつくにの少女 (2022)',
      }),
      anilistEntry(108354, 'OVA', 2019, 1, {
        romaji: 'Totsukuni no Shoujo',
        english: 'The Girl From the Other Side: Siúil, a Rún',
        native: 'とつくにの少女',
      }),
    ],
    [
      seadexItem(108354, 'Kaleido-DDY', '0bf86ff6', [
        [
          '[Kaleido-DDY] Totsukuni no Shoujo (The Girl from the Other Side) - OVA (WEB 1080p FLAC) [B489060A].mkv',
          580834166,
        ],
      ]),
      seadexItem(130550, 'koala', '6d513a91', [
        ['The.Girl.From.the.Other.Side.2022.1080p.Blu-ray.Remux.AVC.TrueHD.5.1-koala.mkv', 21878566362],
      ]),
    ],
  )
  assert.deepEqual(matches, { 'Radarr:item1': [108354, 'Kaleido-DDY'], 'Radarr:item2': [130550, 'koala'] })
})

test('a Radarr film whose title differs from another film’s by a symbol matches its own AniList entry', async () => {
  const matches = await scannedMatches(
    [
      movie(1, 'The Quintessential Quintuplets∽', 2023, '2023-07-14T00:00:00Z', {
        tmdbId: 1153706,
        originalTitle: '五等分の花嫁∽',
        alternateTitles: [{ title: 'Go-toubun no Hanayome∽' }, { title: 'The Quintessential Quintuplets Specials' }],
      }),
    ],
    [
      anilistEntry(103572, 'TV', 2019, 12, {
        romaji: 'Go-toubun no Hanayome',
        english: 'The Quintessential Quintuplets',
        native: '五等分の花嫁',
      }),
      anilistEntry(131520, 'MOVIE', 2022, 1, {
        romaji: 'Go-toubun no Hanayome Movie',
        english: 'The Quintessential Quintuplets Movie',
        native: '映画 五等分の花嫁',
      }),
      anilistEntry(163327, 'SPECIAL', 2023, 2, {
        romaji: 'Go-toubun no Hanayome∽',
        english: 'The Quintessential Quintuplets Specials',
        native: '五等分の花嫁∽',
      }),
    ],
    [
      seadexItem(163327, 'Itsuki Gang', '74bdcb26', [
        ['[Itsuki Gang] Quintessential Quintuplets - S00E03 [BD 1080p x265 Opus] [D4762F7B].mkv', 2715094483],
        ['[Itsuki Gang] Quintessential Quintuplets - S00E02 [BD 1080p x265 Opus] [F525DA02].mkv', 2546434051],
      ]),
      seadexItem(131520, 'P9', 'c3a82696', [
        [
          '[P9] The Quintessential Quintuplets Movie (2022) (BD 1080p HEVC Opus) [Dual-Audio] [199A5360].mkv',
          7240810700,
        ],
      ]),
    ],
  )
  assert.deepEqual(matches, { 'Radarr:item1': [163327, 'Itsuki Gang'] })
})
