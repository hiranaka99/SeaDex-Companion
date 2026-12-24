import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { unwantedReason, wantedParts, type UnwantedReason } from '../shared/download-plan.js'
import { upgradeAvailable } from '../shared/season-status.js'
import { autoNotifyNew, discordMessageBody, type NotifiedResult } from '../server/notifications.js'
import { compareScans } from '../server/scan-comparison.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { cardSizeDelta, groupResults } from '../frontend/src/utils.js'
import { libraryTitles, libraryUpgradeSummary } from '../frontend/src/library-view.js'
import { libraryResult, libraryResults } from '../server/results-view.js'
import type { ReleaseCandidate } from '../server/types.js'
import { applyUserRulesToResults, exclusionRuleKey } from '../server/user-rules.js'
import { assessTitle } from './support/assessment.js'
import { GB, heldTitle, seasonCandidate, type HeldEpisodes } from './support/scanned-library.js'
import { seadexEntry } from './support/seadex-entry.js'
import { seasonResult, type PartFixture, type SeasonFields } from './support/results.js'
import {
  baseConfig,
  installRouter,
  releaseFixture,
  resultFixture,
  type RouterState,
} from './support/download-fixtures.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { downloadClients } from '../server/download-clients.js'
import { consumePlan } from '../server/download-plans.js'
import { acceptDownloadPlan } from '../server/download-submit.js'
import type { Release, ResultItem } from '../shared/contracts.js'
import type { JsonObject } from '../server/types.js'

const release = (fields: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: 'Best',
  tracker: 'Nyaa',
  quality: '',
  tags: [],
  torrent_available: true,
  info_hashes: ['a'.repeat(40)],
  size: 1000,
  ...fields,
})

const parts = (keys: string[], { settled = [], ignored = [] }: { settled?: string[]; ignored?: string[] } = {}) =>
  keys.map((key): PartFixture => ({ key, settled: settled.includes(key), ignored: ignored.includes(key) }))

const cours = (which: { settled?: string[]; ignored?: string[] } = {}) => parts(['Cour 1', 'Cour 2'], which)

const split = (fields: SeasonFields = {}): ResultItem =>
  seasonResult({
    key: 'split',
    status: 'upgrade',
    parts: cours(),
    releases: [
      release({ part: 'Cour 1', releaseGroup: 'One', info_hashes: ['1'.repeat(40)] }),
      release({ part: 'Cour 2', releaseGroup: 'Two', info_hashes: ['2'.repeat(40)] }),
    ],
    ...fields,
  })

const cour1Held = (fields: SeasonFields = {}): ResultItem =>
  split({
    parts: cours({ settled: ['Cour 1'] }),
    releases: [
      release({ part: 'Cour 1', releaseGroup: 'One', info_hashes: ['1'.repeat(40)], ownership: 'named' }),
      release({ part: 'Cour 2', releaseGroup: 'Two', info_hashes: ['2'.repeat(40)] }),
    ],
    ...fields,
  })

const fixtureSeason = (releases: unknown[], fields: SeasonFields = {}): ResultItem =>
  seasonResult({ ...(resultFixture(releases) as unknown as Partial<ResultItem>), ...fields })

const reasons = (season: ResultItem) => season.releases.map((_, index) => unwantedReason(season, index) ?? 'wanted')

describe('upgrade available and wanted parts', () => {
  const cases: {
    name: string
    season: ResultItem
    available: boolean
    wanted: string[]
    reasons: (UnwantedReason | 'wanted')[]
  }[] = [
    {
      name: 'an upgrade wants every part',
      season: split(),
      available: true,
      wanted: ['Cour 1', 'Cour 2'],
      reasons: ['wanted', 'wanted'],
    },
    {
      name: 'a season holding its best releases wants nothing',
      season: split({ status: 'best' }),
      available: false,
      wanted: [],
      reasons: ['no_upgrade', 'no_upgrade'],
    },
    {
      name: 'a partial season with an upgrade available wants its parts',
      season: split({ status: 'partial', upgrade_available: true }),
      available: true,
      wanted: ['Cour 1', 'Cour 2'],
      reasons: ['wanted', 'wanted'],
    },
    {
      name: 'a partial season without an upgrade wants nothing',
      season: split({ status: 'partial' }),
      available: false,
      wanted: [],
      reasons: ['no_upgrade', 'no_upgrade'],
    },
    {
      name: 'an ignored season keeps its upgrade but wants nothing',
      season: split({ excluded: true }),
      available: true,
      wanted: [],
      reasons: ['ignored', 'ignored'],
    },
    {
      name: 'an ignored part is not wanted',
      season: split({ parts: cours({ ignored: ['Cour 2'] }) }),
      available: true,
      wanted: ['Cour 1'],
      reasons: ['wanted', 'ignored_part'],
    },
    {
      name: 'a part the library settles is not wanted',
      season: cour1Held(),
      available: true,
      wanted: ['Cour 2'],
      reasons: ['owned', 'wanted'],
    },
    {
      name: 'an owned release that settles its part takes the part out, other releases included',
      season: split({
        parts: cours({ settled: ['Cour 1'] }),
        releases: [
          release({ part: 'Cour 1', releaseGroup: 'One' }),
          release({ part: 'Cour 1', kind: 'alt', releaseGroup: 'Held', ownership: 'named' }),
          release({ part: 'Cour 2', releaseGroup: 'Two' }),
        ],
      }),
      available: true,
      wanted: ['Cour 2'],
      reasons: ['settled', 'not_offered', 'wanted'],
    },
    {
      name: 'an owned target that does not settle its part leaves the best release wanted (strict mode)',
      season: split({
        releases: [
          release({ part: 'Cour 1', releaseGroup: 'One' }),
          release({ part: 'Cour 1', kind: 'alt', releaseGroup: 'Held', target: true, ownership: 'named' }),
          release({ part: 'Cour 2', releaseGroup: 'Two' }),
        ],
      }),
      available: true,
      wanted: ['Cour 1', 'Cour 2'],
      reasons: ['wanted', 'owned', 'wanted'],
    },
    {
      name: 'a part whose only release is excluded is not wanted',
      season: split({
        releases: [
          release({ part: 'Cour 1', releaseGroup: 'One', excluded_by: 'Ignored tracker' }),
          release({ part: 'Cour 2', releaseGroup: 'Two' }),
        ],
      }),
      available: true,
      wanted: ['Cour 2'],
      reasons: ['not_offered', 'wanted'],
    },
    {
      name: 'a part stays wanted when nothing can fetch it yet',
      season: split({
        releases: [release({ part: 'Cour 1', releaseGroup: 'One', torrent_available: false, info_hashes: [] })],
      }),
      available: true,
      wanted: ['Cour 1'],
      reasons: ['wanted'],
    },
  ]

  for (const { name, season, available, wanted, reasons: expected } of cases)
    test(name, () => {
      assert.equal(upgradeAvailable(season), available)
      assert.deepEqual(
        wantedParts(season).map(part => part.part),
        wanted,
      )
      assert.deepEqual(reasons(season), expected)
      const options = new Set(wantedParts(season).flatMap(part => part.options.map(option => option.index)))
      assert.deepEqual(
        season.releases.map((_, index) => options.has(index)),
        expected.map(reason => reason === 'wanted'),
      )
    })
})

describe('notifications announce wanted parts', () => {
  const config = { ...DEFAULT_CONFIG, notify_enabled: true, webhook: 'https://discord.example/webhook' }
  const deliveries = () => {
    let saved = new Set<string>()
    const sent: string[] = []
    const dependencies = {
      load: () => new Set(saved),
      save: (keys: Set<string>) => {
        saved = new Set(keys)
      },
      send: async (_webhook: string, results: NotifiedResult[], onSent?: (result: NotifiedResult) => void) => {
        for (const result of results) {
          sent.push(result.key)
          onSent?.(result)
        }
        return results.length
      },
    }
    const notify = (results: ResultItem[]) => autoNotifyNew(config, results, compareScans([], results), dependencies)
    return { sent, notify }
  }
  const ignoredRemainder = () => cour1Held({ parts: cours({ settled: ['Cour 1'], ignored: ['Cour 2'] }) })

  test('a season whose only remaining part is ignored is not announced', async () => {
    const { sent, notify } = deliveries()
    assert.equal(await notify([ignoredRemainder()]), 0)
    assert.deepEqual(sent, [])
  })

  test('a season with a wanted part is announced once', async () => {
    const { sent, notify } = deliveries()
    await notify([split({ parts: cours({ ignored: ['Cour 2'] }) })])
    await notify([split({ parts: cours({ ignored: ['Cour 2'] }) })])
    assert.deepEqual(sent, ['split'])
  })

  describe('and name only their releases', () => {
    const message = (fields: SeasonFields) => {
      const { content, embeds } = discordMessageBody(split(fields))
      const values = Object.fromEntries(embeds[0].fields.map((field: JsonObject) => [field.name, field.value]))
      return [String(content).split(' — ')[1], values['Upgrade to'], values.Alternatives]
    }
    const listed = (part: string, releaseGroup: string, fields: Partial<Release> = { target: true }) =>
      release({ part, releaseGroup, quality: '1080p', ...fields })
    const second = [listed('Cour 2', 'Second'), listed('Cour 2', 'Second Alt', { kind: 'alt' })]

    test('not those of an ignored cour or of one the library settles', () => {
      const season = {
        best_group: 'First + Second',
        releases: [
          listed('Cour 1', 'First', { target: true, ownership: 'mismatched' }),
          listed('Cour 1', 'First Alt', { kind: 'alt' }),
          ...second,
        ],
      }
      const expected = ['upgrade available: Second', 'Second · 1080p · Nyaa', 'Second Alt (1080p)']
      assert.deepEqual(message({ ...season, parts: cours({ ignored: ['Cour 1'] }) }), expected)
      assert.deepEqual(message({ ...season, parts: cours({ settled: ['Cour 1'] }) }), expected)
    })

    test('with the quality and tracker only where every cour shares it', () => {
      const first = listed('Cour 1', 'First', { target: true, quality: '2160p' })
      assert.deepEqual(message({ releases: [first, ...second] }), [
        'upgrade available: First + Second',
        'First + Second · Nyaa',
        'Second Alt (1080p)',
      ])
      const both = ['Cour 1', 'Cour 2'].map(part => listed(part, 'Batch'))
      assert.deepEqual(message({ releases: both }), ['upgrade available: Batch', 'Batch · 1080p · Nyaa', undefined])
    })
  })

  test('ignoring a part and restoring it does not announce the same upgrade again', async () => {
    const { sent, notify } = deliveries()
    await notify([cour1Held()])
    await notify([ignoredRemainder()])
    await notify([cour1Held()])
    assert.deepEqual(sent, ['split'])
  })
})

describe('the library summary line follows wanted parts', () => {
  const season = (key: string, title: string, fields: SeasonFields = {}) =>
    libraryResult(
      split({
        key,
        title,
        group_id: title.length,
        arr: 'Sonarr',
        season: 1,
        local_size: 500,
        best_size: 2000,
        parts: cours().map(part => ({ ...part, localSize: 250 })),
        ...fields,
      }),
    )

  test('a title whose remaining parts are all ignored is not counted', () => {
    const groups = groupResults([
      season('wanted', 'Wanted'),
      season('ignored', 'Ignored title', {
        parts: cours({ settled: ['Cour 1'], ignored: ['Cour 2'] }),
        releases: cour1Held().releases,
      }),
    ])
    const summary = libraryUpgradeSummary(libraryTitles(groups))
    assert.equal(summary.titles, 1)
    assert.equal(summary.download.bytes, 2000)
    assert.equal(summary.growth, 1500)
  })
})

describe('the size change of a split season follows its wanted parts', () => {
  const FIRST = [1, 2, 3, 4, 5, 6]
  const SECOND = [7, 8, 9, 10, 11, 12]
  const listed = (group: string, episodeGb: number, hash: string, episodes: number[]): ReleaseCandidate => {
    const whole = seasonCandidate(group, episodeGb, hash)
    return {
      ...whole,
      size: episodeGb * episodes.length * GB,
      file_count: episodes.length,
      source_files: episodes.map(episode => whole.source_files![episode - 1]),
    }
  }
  const large = listed('Large', 9, 'a', FIRST)
  const second = listed('Second', 3, 'b', SECOND)

  function sizes(
    releases: [ReleaseCandidate[], ReleaseCandidate[]],
    { held = { Old: [...FIRST, ...SECOND] }, ignored = [] }: { held?: HeldEpisodes; ignored?: string[] } = {},
  ) {
    const item = heldTitle(1, 'Show', held)
    item.seasons[1].sizes_by_episode = Object.fromEntries([...FIRST, ...SECOND].map(episode => [episode, 2 * GB]))
    item.seasons[1].size = 24 * GB
    const results = assessTitle({
      item,
      chain: [
        { season: 1, id: 42, ids: [42, 43], parts: [42, 43].map(id => ({ id, episodeCount: 6 })), episodeCount: 12 },
      ],
      catalog: new Map(releases.flatMap((cour, index) => (cour.length ? [[42 + index, seadexEntry(cour)]] : []))),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    })
    const exclusions = ignored.map(part => exclusionRuleKey('Sonarr:item1', 1, part))
    const groups = groupResults(libraryResults(applyUserRulesToResults(results, { mappings: {}, exclusions })))
    const summary = libraryUpgradeSummary(libraryTitles(groups))
    return {
      offered: groups[0].seasons.flatMap(season => wantedParts(season).map(({ part }) => part)),
      card: cardSizeDelta(groups[0])! / GB,
      growth: summary.growth! / GB,
      download: summary.download.bytes / GB,
    }
  }

  test('every cour counts when each has an upgrade', () => {
    assert.deepEqual(sizes([[large], [second]]), {
      offered: ['Cour 1', 'Cour 2'],
      card: 54 + 18 - 24,
      growth: 54 + 18 - 24,
      download: 54 + 18,
    })
  })

  const onlySecond = { offered: ['Cour 2'], card: 18 - 12, growth: 18 - 12, download: 18 }

  test('an ignored cour is left out', () => {
    assert.deepEqual(sizes([[large], [second]], { ignored: ['Cour 1'] }), onlySecond)
  })

  test('a cour SeaDex lists nothing for is left out', () => {
    assert.deepEqual(sizes([[], [second]]), onlySecond)
  })

  test('a cour settled by a best release other than its target is left out', () => {
    const small = listed('Small', 2, 'c', FIRST)
    assert.deepEqual(sizes([[large, small], [second]], { held: { Small: FIRST, Old: SECOND } }), onlySecond)
  })

  test('a season whose files name no release group is sized by the files of its wanted cours', () => {
    const held = {}
    assert.deepEqual(sizes([[large], [second]], { held }), {
      offered: ['Cour 1', 'Cour 2'],
      card: 54 + 18 - 24,
      growth: 54 + 18 - 24,
      download: 54 + 18,
    })
    assert.deepEqual(sizes([[], [second]], { held }), onlySecond)
    assert.deepEqual(sizes([[large], [second]], { held, ignored: ['Cour 1'] }), onlySecond)
  })

  test('a cour with a target for each stretch of its episodes is sized by the files each would replace', () => {
    const start = listed('Start', 3, 'd', [1, 2, 3])
    const rest = { ...listed('Rest', 2.5, 'e', [4, 5, 6]), is_best: false }
    const upgrade = { offered: ['Cour 1', 'Cour 1', 'Cour 2'], card: 10.5, growth: 10.5, download: 34.5 }
    assert.deepEqual(sizes([[start, rest], [second]]), upgrade)
    assert.deepEqual(sizes([[start, rest], [second]], { held: {} }), upgrade)
  })

  test('a wanted cour whose files have no known size leaves the change unknown', () => {
    const [card] = groupResults([libraryResult(split({ group_id: 1, local_size: 500, best_size: 2000 }))])
    assert.equal(cardSizeDelta(card), null)
  })
})

describe('batch preflight refuses what bulk review does not offer', () => {
  test('each unwanted row is blocked with the reason bulk review would give', async () => {
    const cleanup = installRouter({ calls: [] })
    try {
      const hash = (digit: string) => digit.repeat(40)
      const results = [
        fixtureSeason(
          [
            releaseFixture({ releaseGroup: 'One', info_hashes: [hash('1')] }),
            releaseFixture({ releaseGroup: 'Held', kind: 'alt', ownership: 'named', info_hashes: [hash('2')] }),
            releaseFixture({ releaseGroup: 'Two', part: 'Cour 2', info_hashes: [hash('3')] }),
            releaseFixture({ releaseGroup: 'Three', part: 'Cour 3', info_hashes: [hash('4')] }),
          ],
          { parts: parts(['Cour 1', 'Cour 2', 'Cour 3'], { settled: ['Cour 1'], ignored: ['Cour 2'] }) },
        ),
      ]
      const config = baseConfig({ download_mode: 'torrent_only' })
      const plan = await buildDownloadPlan(
        config,
        [0, 2, 3].map(release => ({ key: 'show-1', release })),
        { kind: 'bulk', results, clients: downloadClients(config) },
      )
      assert.ok('review' in plan)
      assert.deepEqual(
        plan.review.blocked.map(row => [row.release, row.code, row.reason]),
        [
          [0, 'owned', 'The releases in your library already settle this part of the season.'],
          [2, 'ignored', 'This part is ignored, so the upgrade plan leaves it out.'],
        ],
      )
    } finally {
      cleanup()
    }
  })

  test('a bulk review of one row blocks it as a bulk review of several would', async () => {
    const cleanup = installRouter({ calls: [] })
    try {
      const results = [
        fixtureSeason([releaseFixture({ releaseGroup: 'One', ownership: 'named' })], {
          parts: parts(['Cour 1'], { settled: ['Cour 1'] }),
        }),
      ]
      const config = baseConfig({ download_mode: 'torrent_only' })
      const { review, plan } = await buildDownloadPlan(config, [{ key: 'show-1', release: 0 }], {
        results,
        clients: downloadClients(config),
        kind: 'bulk',
      })
      assert.deepEqual(
        review.blocked.map(row => [row.release, row.code]),
        [[0, 'owned']],
      )
      assert.deepEqual(plan.selections, [])
      const single = await buildDownloadPlan(config, [{ key: 'show-1', release: 0 }], {
        results,
        clients: downloadClients(config),
        kind: 'single',
      })
      assert.deepEqual(single.review.blocked, [])
      assert.equal(single.plan.selections.length, 1)
    } finally {
      cleanup()
    }
  })

  test('ignoring a season or a part keeps it out of bulk review, but a single review sends it', async () => {
    const cleanup = installRouter({ calls: [] })
    try {
      const hash = (digit: string) => digit.repeat(40)
      const config = baseConfig({ download_mode: 'torrent_only' })
      const review = (kind: 'single' | 'bulk', ignored: SeasonFields, release: number) =>
        buildDownloadPlan(config, [{ key: 'show-1', release }], {
          kind,
          clients: downloadClients(config),
          results: [
            fixtureSeason(
              [
                releaseFixture({ releaseGroup: 'One', info_hashes: [hash('1')] }),
                releaseFixture({ releaseGroup: 'Two', part: 'Cour 2', info_hashes: [hash('2')] }),
              ],
              { parts: cours(), ...ignored },
            ),
          ],
        })
      for (const [ignored, release] of [
        [{ excluded: true }, 0],
        [{ parts: cours({ ignored: ['Cour 2'] }) }, 1],
      ] as [SeasonFields, number][]) {
        const bulk = await review('bulk', ignored, release)
        assert.equal(bulk.review.blocked.length, 1, `bulk review blocks ${JSON.stringify(ignored)}`)
        const single = await review('single', ignored, release)
        assert.deepEqual(single.review.blocked, [], `a single review sends ${JSON.stringify(ignored)}`)
        assert.equal(single.plan.selections.length, 1)
      }
    } finally {
      cleanup()
    }
  })

  test('confirming a bulk plan left with one row applies the bulk rules to it', async () => {
    const state: RouterState = { calls: [] }
    const cleanup = installRouter(state)
    try {
      const hash = (digit: string) => digit.repeat(40)
      const listed = (held: string[]) => [
        fixtureSeason(
          [
            releaseFixture({ releaseGroup: 'One', info_hashes: [hash('1')] }),
            releaseFixture({ releaseGroup: 'Two', part: 'Cour 2', info_hashes: [hash('2')] }),
          ].map(release => (held.includes(release.part) ? { ...release, ownership: 'named' } : release)),
          { parts: cours({ settled: held }) },
        ),
      ]
      const config = baseConfig({ download_mode: 'torrent_only' })
      const { plan } = await buildDownloadPlan(
        config,
        [0, 1].map(release => ({ key: 'show-1', release })),
        { results: listed(['Cour 1']), clients: downloadClients(config), kind: 'bulk' },
      )
      assert.deepEqual(
        plan.selections.map(selection => selection.release),
        [1],
      )
      state.calls.length = 0
      const { job, completion } = await acceptDownloadPlan(
        config,
        consumePlan(plan.id)!,
        { disk_space: true },
        listed(['Cour 1', 'Cour 2']),
        downloadClients(config),
      )
      await completion
      assert.deepEqual(
        job.failures.map(failure => [failure.label, failure.code]),
        [['Show S01 · Cour 2 [Two]', 'owned']],
      )
      assert.ok(!state.calls.some(call => call.includes('/torrents/add')), 'nothing was sent to qBittorrent')
    } finally {
      cleanup()
    }
  })
})
