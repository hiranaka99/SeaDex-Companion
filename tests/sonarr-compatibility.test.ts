import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { test } from 'node:test'
import { DEFAULT_CONFIG } from '../server/config.js'
import { loadLocalLibrary, seriesEpisodes } from '../server/library.js'
import { testIntegration } from '../server/integration-tests.js'

async function serve(handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))),
  }
}

for (const version of [4, 5]) {
  test(`scans Sonarr ${version} with its advertised API and URL base`, async () => {
    const apiVersion = version === 5 ? 'v5' : 'v3'
    const requests: string[] = []
    const fixture = await serve((request, response) => {
      requests.push(new URL(request.url!, 'http://fixture').pathname)
      if (request.headers['x-api-key'] !== 'fixture-key') {
        response.writeHead(401).end()
        return
      }
      const url = new URL(request.url!, 'http://fixture')
      if (version === 5 && url.pathname === '/sonarr/api') {
        response.writeHead(301, { Location: 'api/' }).end()
        return
      }
      if (url.pathname === '/sonarr/api' || url.pathname === '/sonarr/api/') {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ current: apiVersion, deprecated: version === 5 ? ['v3'] : [] }))
        return
      }
      const prefix = `/sonarr/api/${apiVersion}`
      if (url.pathname === `${prefix}/series`) {
        response.writeHead(301, { Location: 'series/' }).end()
        return
      }
      if (url.pathname === `${prefix}/episode`) {
        response.writeHead(307, { Location: `episode/${url.search}` }).end()
        return
      }
      const includeFile =
        version === 5
          ? url.searchParams.get('includeSubresources') === 'episodeFile'
          : url.searchParams.get('includeEpisodeFile') === 'true'
      let data: unknown
      if (url.pathname === `${prefix}/system/status`) data = { appName: 'Sonarr', version: `${version}.0.0` }
      else if (url.pathname === `${prefix}/series/`)
        data = [
          {
            id: 10,
            title: 'Example',
            titleSlug: 'example',
            seasonType: 'dvd',
            seasons: [
              { seasonNumber: 0, statistics: { sizeOnDisk: 0 } },
              {
                seasonNumber: 1,
                monitored: true,
                statistics: { sizeOnDisk: 300, episodeFileCount: 1, totalEpisodeCount: 2 },
              },
              { seasonNumber: 2, statistics: { sizeOnDisk: 0 } },
            ],
          },
        ]
      else if (url.pathname === `${prefix}/episode/` && url.searchParams.get('seriesId') === '10')
        data = [
          {
            seasonNumber: 0,
            episodeNumber: 1,
            absoluteEpisodeNumber: 0,
            title: 'Recap',
            episodeFileId: 0,
            airDate: '2023-12-25',
          },
          {
            seasonNumber: 1,
            episodeNumber: 1,
            absoluteEpisodeNumber: 1,
            title: 'Start',
            episodeFileId: 20,
            ...(includeFile ? { episodeFile: { id: 20, releaseGroup: 'IK', size: 300 } } : {}),
            airDate: '2024-01-01',
          },
          { seasonNumber: 1, episodeNumber: 2, absoluteEpisodeNumber: 2, episodeFileId: 0, airDate: '2024-01-08' },
          {
            seasonNumber: 0,
            episodeNumber: 2,
            absoluteEpisodeNumber: 3,
            title: 'Interlude',
            episodeFileId: 0,
            airDate: '2024-06-01',
          },
          { seasonNumber: 2, episodeNumber: 1, absoluteEpisodeNumber: 4, episodeFileId: 0 },
        ]
      else if (url.pathname === `${prefix}/episodefile` && url.searchParams.get('seriesId') === '10')
        data = [{ id: 20, releaseGroup: 'IK', size: 300 }]
      else {
        response.writeHead(404).end()
        return
      }
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(data))
    })
    try {
      const config = {
        ...DEFAULT_CONFIG,
        sonarr_url: `${fixture.url}/sonarr/api/${apiVersion}/`,
        sonarr_key: 'fixture-key',
      }
      assert.equal(await testIntegration(config, 'sonarr'), `Connected to Sonarr ${version}.0.0`)
      const { items } = await loadLocalLibrary(config)
      assert.deepEqual(items, [
        {
          arr: 'Sonarr',
          id: 10,
          title: 'Example',
          slug: 'example',
          ...(version === 5 ? { episode_order: 'dvd' } : {}),
          episodes: [
            { season: 0, episode: 1, title: 'Recap', air_date: '2023-12-25' },
            { season: 0, episode: 2, absolute: 3, title: 'Interlude', air_date: '2024-06-01' },
            { season: 1, episode: 1, absolute: 1, air_date: '2024-01-01' },
            { season: 1, episode: 2, absolute: 2, air_date: '2024-01-08' },
            { season: 2, episode: 1, absolute: 4 },
          ],
          seasons: {
            1: {
              groups: [],
              size: 300,
              episode_numbers: [1, 2],
              episode_count: 2,
              missing_episode_count: 1,
              groups_by_episode: { IK: [1] },
              sizes_by_episode: { 1: 300 },
              files: [{ size: 300, episodes: [1], group: 'IK' }],
              monitored: true,
              every_episode_has_file: false,
            },
          },
        },
      ])
      const prefix = `/sonarr/api/${apiVersion}`
      assert.deepEqual(
        requests.filter(path => path.startsWith(`${prefix}/episode`)),
        [`${prefix}/episode`, `${prefix}/episode/`],
      )
    } finally {
      await fixture.close()
    }
  })
}

test('Sonarr and Radarr redirects cannot send credentials to another origin', async () => {
  let leakedRequests = 0
  const sink = await serve((_request, response) => {
    leakedRequests++
    response.end('{}')
  })
  const fixture = await serve((_request, response) => {
    response.writeHead(301, { Location: `${sink.url}/api` }).end()
  })
  try {
    const config = { ...DEFAULT_CONFIG, sonarr_url: fixture.url, sonarr_key: 'secret' }
    const radarr = { ...DEFAULT_CONFIG, radarr_url: fixture.url, radarr_key: 'secret' }
    await assert.rejects(() => testIntegration(config, 'sonarr'), /HTTP 301/)
    await assert.rejects(() => testIntegration(radarr, 'radarr'), /HTTP 301/)
    await assert.rejects(() => loadLocalLibrary(config), /HTTP 301/)
    assert.equal(leakedRequests, 0)
  } finally {
    await fixture.close()
    await sink.close()
  }
})

for (const [service, name, apiVersion] of [
  ['sonarr', 'Sonarr', 'v3'],
  ['sonarr', 'Sonarr', 'v5'],
  ['radarr', 'Radarr', 'v3'],
] as const) {
  test(`testing ${name} ${apiVersion} entered without its URL base names the address to enter`, async () => {
    const fixture = await serve((request, response) => {
      const { pathname } = new URL(request.url!, 'http://fixture')
      if (!pathname.startsWith('/base/')) return void response.writeHead(307, { Location: `/base${pathname}` }).end()
      if (request.headers['x-api-key'] !== 'key') return void response.writeHead(401).end()
      if (pathname === '/base/api') return void response.end(JSON.stringify({ current: apiVersion }))
      if (pathname !== `/base/api/${apiVersion}/system/status`) return void response.writeHead(404).end()
      response.end(JSON.stringify({ appName: name, version: '4.0.0' }))
    })
    const test = (url: string) =>
      testIntegration({ ...DEFAULT_CONFIG, [`${service}_url`]: url, [`${service}_key`]: 'key' }, service)
    try {
      for (const entered of [fixture.url, `${fixture.url}/`, `${fixture.url}/api/v3`])
        await assert.rejects(test(entered), {
          message: `Connected to ${name} 4.0.0, but only through a redirect. Enter ${fixture.url}/base as its Server URL.`,
        })
      assert.equal(await test(`${fixture.url}/base`), `Connected to ${name} 4.0.0`)
    } finally {
      await fixture.close()
    }
  })
}

test('a redirect that keeps the address passes the test of Sonarr, which scans follow, and fails that of Radarr', async () => {
  const fixture = await serve((request, response) => {
    const { pathname } = new URL(request.url!, 'http://fixture')
    if (!pathname.endsWith('/')) return void response.writeHead(301, { Location: `${pathname}/` }).end()
    response.end(JSON.stringify(pathname === '/api/' ? { current: 'v3' } : { version: '4.0.0' }))
  })
  try {
    const url = fixture.url.replace('http', 'HTTP')
    const config = { ...DEFAULT_CONFIG, sonarr_url: url, sonarr_key: 'key', radarr_url: url, radarr_key: 'key' }
    assert.equal(await testIntegration(config, 'sonarr'), 'Connected to Sonarr 4.0.0')
    await assert.rejects(testIntegration(config, 'radarr'), /only through a redirect to .*\/api\/v3\/system\/status\/$/)
  } finally {
    await fixture.close()
  }
})

test('Sonarr redirect loops fail rather than hanging the scan', async () => {
  let requests = 0
  const fixture = await serve((_request, response) => {
    requests++
    response.writeHead(301, { Location: '/api' }).end()
  })
  try {
    await assert.rejects(
      () => loadLocalLibrary({ ...DEFAULT_CONFIG, sonarr_url: fixture.url, sonarr_key: 'key' }),
      /HTTP 301/,
    )
    assert.ok(requests <= 6)
  } finally {
    await fixture.close()
  }
})

test('unsupported Sonarr API versions produce an actionable error', async () => {
  const fixture = await serve((_request, response) => {
    response.setHeader('Content-Type', 'application/json')
    response.end('{"current":"v99"}')
  })
  try {
    await assert.rejects(
      () => testIntegration({ ...DEFAULT_CONFIG, sonarr_url: fixture.url, sonarr_key: 'key' }, 'sonarr'),
      /Unsupported Sonarr API version: v99/,
    )
  } finally {
    await fixture.close()
  }
})

test('the episode order is read from a real Sonarr v5 series resource', async () => {
  const series = JSON.parse(
    readFileSync(new URL('../../tests/fixtures/sonarr/v5-series-dvd-order.json', import.meta.url), 'utf8'),
  )
  const fixture = await serve((request, response) => {
    const url = new URL(request.url!, 'http://fixture')
    const json = (data: unknown) => {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(data))
    }
    if (url.pathname === '/api') return json({ current: 'v5', deprecated: ['v3'] })
    if (url.pathname === '/api/v5/series') return json([series])
    if (url.pathname === '/api/v5/episode')
      return json([
        { seasonNumber: 2, episodeNumber: 1, episodeFileId: 0 },
        { seasonNumber: 1, episodeNumber: 2, episodeFileId: 0, airDate: '2010-10-09' },
        { seasonNumber: 1, episodeNumber: 1, episodeFileId: 0, airDate: '2010-10-02' },
      ])
    if (url.pathname === '/api/v5/episodefile') return json([])
    response.writeHead(404).end()
  })
  try {
    const {
      items: [item],
    } = await loadLocalLibrary({ ...DEFAULT_CONFIG, sonarr_url: fixture.url, sonarr_key: 'key' })
    assert.equal(item.title, 'Panty & Stocking with Garterbelt')
    assert.equal(item.episode_order, 'dvd')
    assert.deepEqual(item.episodes, [
      { season: 1, episode: 1, absolute: 1, air_date: '2010-10-02' },
      { season: 1, episode: 2, absolute: 2, air_date: '2010-10-09' },
      { season: 2, episode: 1, absolute: 3 },
    ])
  } finally {
    await fixture.close()
  }
})

test('a series where some regular episodes lack an absolute number has them counted in order and its specials not numbered', async () => {
  const fixture = await serve((request, response) => {
    const url = new URL(request.url!, 'http://fixture')
    const json = (data: unknown) => {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(data))
    }
    if (url.pathname === '/api') return json({ current: 'v3', deprecated: [] })
    if (url.pathname === '/api/v3/series')
      return json([
        {
          id: 10,
          title: 'Example',
          titleSlug: 'example',
          seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }],
        },
      ])
    if (url.pathname === '/api/v3/episode')
      return json([
        { seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, airDate: '2020-01-01' },
        { seasonNumber: 1, episodeNumber: 2, absoluteEpisodeNumber: 2, airDate: '2020-01-08' },
        { seasonNumber: 2, episodeNumber: 1, airDate: '2021-01-01' },
        { seasonNumber: 2, episodeNumber: 2, absoluteEpisodeNumber: 25, airDate: '2021-01-08' },
        { seasonNumber: 0, episodeNumber: 1, absoluteEpisodeNumber: 3, title: 'OVA', airDate: '2020-06-01' },
      ])
    if (url.pathname === '/api/v3/episodefile') return json([])
    response.writeHead(404).end()
  })
  try {
    const {
      items: [item],
    } = await loadLocalLibrary({ ...DEFAULT_CONFIG, sonarr_url: fixture.url, sonarr_key: 'key' })
    assert.deepEqual(item.episodes, [
      { season: 0, episode: 1, title: 'OVA', air_date: '2020-06-01' },
      { season: 1, episode: 1, absolute: 1, air_date: '2020-01-01' },
      { season: 1, episode: 2, absolute: 2, air_date: '2020-01-08' },
      { season: 2, episode: 1, absolute: 3, air_date: '2021-01-01' },
      { season: 2, episode: 2, absolute: 4, air_date: '2021-01-08' },
    ])
  } finally {
    await fixture.close()
  }
})

test('episodes after the last numbered one are numbered on, past the specials, and every number Sonarr gives is kept', () => {
  const numbered = [
    { seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1 },
    { seasonNumber: 0, episodeNumber: 1, absoluteEpisodeNumber: 2 },
    { seasonNumber: 1, episodeNumber: 2, absoluteEpisodeNumber: 3 },
    { seasonNumber: 0, episodeNumber: 2, absoluteEpisodeNumber: 4 },
  ]
  const placeholders = [
    { seasonNumber: 2, episodeNumber: 1, title: 'TBA' },
    { seasonNumber: 2, episodeNumber: 2, title: 'TBA' },
  ]
  assert.deepEqual(seriesEpisodes([...numbered, ...placeholders]), [
    ...seriesEpisodes(numbered),
    { season: 2, episode: 1, absolute: 5 },
    { season: 2, episode: 2, absolute: 6 },
  ])
})

test('a regular episode carries how many parts its title names, and no other title', () => {
  const partsOf = (title: string) => seriesEpisodes([{ seasonNumber: 1, episodeNumber: 1, title }])[0].title_parts
  assert.equal(partsOf('Ougi Formula - Parts 1 & 2'), 2)
  assert.equal(partsOf('The Long Night (Parts 3 and 4)'), 2)
  assert.equal(partsOf('Finale, Parts 1-3'), 3)
  assert.equal(partsOf('Sodachi Riddle - Part 1'), 1)
  assert.equal(partsOf('Sodachi Riddle (Part 12)'), 1)
  for (const title of [
    'Part 1/2',
    'Part 1 & 2',
    'Part 1 & Part 2',
    'Parts 1/2',
    'Parts 2 & 1',
    'Parts 1 & 2 & 3',
    'Parts 1 & 2: The Return',
    'Counterpart 2',
    'Counterparts 1 & 2',
    'Part Time 2',
    'Spare Parts',
    'Episode 1 & 2',
    'TBA',
  ])
    assert.equal(partsOf(title), undefined, title)
  assert.deepEqual(seriesEpisodes([{ seasonNumber: 0, episodeNumber: 1, title: 'Tsubasa Family - Part 1' }]), [
    { season: 0, episode: 1, title: 'Tsubasa Family - Part 1' },
  ])
})

test('episode files come inline with the episodes, and only a series with some left out asks for them separately', async () => {
  const files = {
    20: { id: 20, releaseGroup: 'IK', size: 600 },
    21: { id: 21, releaseGroup: 'Yameii', size: 250 },
  }
  const episodes = [
    { seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, episodeFileId: 20, airDate: '2024-01-01' },
    { seasonNumber: 1, episodeNumber: 2, absoluteEpisodeNumber: 2, episodeFileId: 20, airDate: '2024-01-08' },
    { seasonNumber: 1, episodeNumber: 3, absoluteEpisodeNumber: 3, episodeFileId: 21, airDate: '2024-01-15' },
    { seasonNumber: 1, episodeNumber: 4, absoluteEpisodeNumber: 4, episodeFileId: 0, airDate: '2024-01-22' },
    { seasonNumber: 1, episodeNumber: 5, absoluteEpisodeNumber: 5, episodeFileId: 0, airDate: '2999-01-01' },
  ]
  const load = async (version: 'v3' | 'v5', inline: (episode: (typeof episodes)[number]) => boolean) => {
    const requests: string[] = []
    const prefix = `/api/${version}`
    const fixture = await serve((request, response) => {
      const url = new URL(request.url!, 'http://fixture')
      requests.push(`${url.pathname}${url.search}`)
      const json = (data: unknown) => {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(data))
      }
      if (url.pathname === '/api') return json({ current: version, deprecated: [] })
      if (url.pathname === `${prefix}/series`)
        return json([
          {
            id: 10,
            title: 'Example',
            titleSlug: 'example',
            seasons: [{ seasonNumber: 1, statistics: { sizeOnDisk: 850 } }],
          },
        ])
      if (url.pathname === `${prefix}/episode` && url.searchParams.get('seriesId') === '10')
        return json(
          episodes.map(episode =>
            episode.episodeFileId && inline(episode)
              ? { ...episode, episodeFile: files[episode.episodeFileId as 20 | 21] }
              : episode,
          ),
        )
      if (url.pathname === `${prefix}/episodefile` && url.searchParams.get('seriesId') === '10')
        return json(Object.values(files))
      response.writeHead(404).end()
    })
    try {
      const { items } = await loadLocalLibrary({ ...DEFAULT_CONFIG, sonarr_url: fixture.url, sonarr_key: 'key' })
      return { items, requests: requests.filter(path => path.startsWith(`${prefix}/episode`)) }
    } finally {
      await fixture.close()
    }
  }
  const expected = {
    groups: [],
    size: 850,
    episode_numbers: [1, 2, 3, 4, 5],
    episode_count: 5,
    missing_episode_count: 1,
    groups_by_episode: { IK: [1, 2], Yameii: [3] },
    sizes_by_episode: { 1: 300, 2: 300, 3: 250 },
    files: [
      { size: 600, episodes: [1, 2], group: 'IK' },
      { size: 250, episodes: [3], group: 'Yameii' },
    ],
    monitored: false,
    every_episode_has_file: false,
  }
  for (const [version, query] of [
    ['v3', 'includeEpisodeFile=true'],
    ['v5', 'includeSubresources=episodeFile'],
  ] as const) {
    const episodeRequest = `/api/${version}/episode?seriesId=10&${query}`
    const inline = await load(version, () => true)
    assert.deepEqual(inline.requests, [episodeRequest], 'One request per series')
    assert.deepEqual(inline.items[0].seasons[1], expected)
    for (const omitted of [(episode: { episodeNumber: number }) => episode.episodeNumber !== 3, () => false]) {
      const fallback = await load(version, omitted)
      assert.deepEqual(
        fallback.requests,
        [episodeRequest, `/api/${version}/episodefile?seriesId=10`],
        'An episode with a file but none inline costs the episode-file request',
      )
      assert.deepEqual(fallback.items, inline.items, 'The item is the same either way')
    }
  }
})
