import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { DATA_DIR, NOTIFIED_FILE } from '../server/paths.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { loadReleaseChanges, recordReleaseChanges } from '../server/release-changes.js'
import { autoNotifyNew, discordMessageBody } from '../server/notifications.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { compareScans } from '../server/scan-comparison.js'
import { historyDetails, historyStatus, summarizeChanges } from '../frontend/src/history.js'
import type { Release, ResultItem } from '../shared/contracts.js'
import type { Config, JsonObject } from '../server/types.js'
import { seasonResult, type PartFixture, type SeasonFields } from './support/results.js'

const hash = (letter: string) => letter.repeat(40)
const release = (group: string, changes: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: group,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 100,
  info_hashes: [hash('a')],
  torrent_available: true,
  ...changes,
})
function season(changes: SeasonFields = {}): ResultItem {
  return seasonResult({
    key: 'Sonarr:42:1:Best',
    group_id: 42,
    arr: 'Sonarr',
    title: 'Show',
    season: 1,
    status: 'best',
    match_status: 'matched',
    have: ['Best'],
    local_size: 1000,
    best_group: 'Best',
    best_size: 100,
    releases: [release('Best')],
    library_key: 'Sonarr:item10',
    url: 'https://seadex.moe/42/',
    notes: '-',
    image: null,
    banner: null,
    anilist_id: 42,
    arr_url: null,
    ...changes,
  })
}
const regressionOf = (previous: ResultItem, current: ResultItem) =>
  compareScans([previous], [current]).seasons[0].regression
const mismatchedBest = () => [release('Best', { ownership: 'mismatched' })]
const replaced = () => season({ status: 'upgrade', have: ['Weekly'], local_size: 700 })

test('losing the best release because the files changed is a regression', () => {
  assert.deepEqual(regressionOf(season(), replaced()), {
    kind: 'regression',
    description: 'Your files changed: Best → Weekly',
  })
  assert.deepEqual(
    regressionOf(season(), season({ status: 'upgrade', local_size: 900, releases: mismatchedBest() })),
    { kind: 'regression', description: 'Your files changed and no longer match the best release' },
    'Same group name, different files',
  )
  assert.deepEqual(
    regressionOf(
      season({ status: 'best' }),
      season({ status: 'partial', upgrade_available: true, have: [], local_size: 0 }),
    ),
    { kind: 'regression', description: 'Your files changed: Best → none' },
  )
})

test('a changed recommendation, unchanged files, or a season that was never best is not a regression', () => {
  assert.equal(
    regressionOf(
      season(),
      season({
        status: 'upgrade',
        have: ['Best'],
        best_group: 'Newer',
        releases: [release('Newer', { info_hashes: [hash('b')] })],
      }),
    ),
    null,
    'SeaDex picked another release',
  )
  assert.equal(
    regressionOf(
      season(),
      season({
        status: 'upgrade',
        have: ['Weekly'],
        local_size: 700,
        releases: [release('Best', { info_hashes: [hash('b')] })],
      }),
    ),
    null,
    'The listed torrent itself changed',
  )
  assert.equal(
    regressionOf(season(), season({ status: 'upgrade', releases: mismatchedBest() })),
    null,
    'The same files, judged anew, are not a change in the library',
  )
  assert.equal(regressionOf(season({ status: 'upgrade', have: ['Old'] }), replaced()), null)
  assert.equal(
    regressionOf(season(), season({ have: ['Best', 'Extra'], local_size: 1200 })),
    null,
    'Still on the best release',
  )
  assert.deepEqual(regressionOf(season(), { ...replaced(), notes: 'Updated note' })?.kind, 'regression')
  const ignoredCour = (changes: SeasonFields) =>
    season({
      status: 'upgrade',
      precise_part_ownership: true,
      releases: [release('Best', { part: 'Cour 1' }), release('Best', { part: 'Cour 2' })],
      parts: [
        { key: 'Cour 1', settled: true, holders: ['Best'] },
        { key: 'Cour 2', ignored: true },
      ],
      ...changes,
    })
  assert.equal(
    regressionOf(ignoredCour({}), ignoredCour({ have: ['Weekly'], local_size: 700 })),
    null,
    'A season whose upgrade was ignored was never best',
  )
})

test('scan history tells a regression apart from a new upgrade', () => {
  const upgradeOnly = season({
    key: 'Sonarr:43:1:Best',
    library_key: 'Sonarr:item11',
    title: 'Other',
    status: 'upgrade',
    have: ['Old'],
  })
  const before = [
    season(),
    season({
      key: 'Sonarr:43:1:Old',
      library_key: 'Sonarr:item11',
      title: 'Other',
      status: 'best',
      have: ['Old'],
      best_group: 'Old',
      releases: [release('Old')],
    }),
  ]
  const entry = buildScanHistoryEntry(compareScans(before, [replaced(), upgradeOnly]), '2026-11-25 10:00:00')
  assert.deepEqual(
    entry.changes.map(change => [change.title, change.type, change.from, change.to]),
    [
      ['Show', 'regression', 'best', 'upgrade'],
      ['Other', 'upgrade', 'best', 'upgrade'],
    ],
  )
  assert.deepEqual(entry.changes[0].details, ['Your files changed: Best → Weekly'])
  assert.deepEqual(entry.changes[0].release_changes, [
    { kind: 'regression', description: 'Your files changed: Best → Weekly' },
  ])

  const baseline = buildScanHistoryEntry(
    compareScans(before, [replaced()], { settingsChanged: true }),
    '2026-11-25 10:00:00',
  )
  assert.equal(baseline.changes.find(change => change.title === 'Show')?.type, 'upgrade')

  const shown = entry.changes
  assert.deepEqual(summarizeChanges(shown), [
    { type: 'regression', count: 1, label: 'no longer best' },
    { type: 'upgrade', count: 1, label: 'upgrade available' },
  ])
  const status = historyStatus(shown[0])
  assert.deepEqual([status?.fromLabel, status?.toLabel], ['Best owned', 'Upgrade available'])
  assert.deepEqual(historyDetails(shown[0]), [
    { summary: 'No longer on the best release', release: 'Your files changed: Best → Weekly', part: undefined },
  ])
})

test('a regression becomes an unseen change, unless the results are a new baseline', async () => {
  const file = join(DATA_DIR, 'regression-changes.test.json')
  try {
    await recordReleaseChanges(compareScans([season()], [replaced()]), file, '2026-11-25T10:00:00.000Z')
    const stored = Object.values(loadReleaseChanges(file)).flat()
    assert.deepEqual(
      stored.map(change => [change.kind, change.description, change.detected_at]),
      [['regression', 'Your files changed: Best → Weekly', '2026-11-25T10:00:00.000Z']],
    )
    await recordReleaseChanges(
      compareScans([replaced()], [season({ status: 'upgrade', have: ['Third'], local_size: 5 })], {
        settingsChanged: true,
      }),
      file,
      '2026-11-26T10:00:00.000Z',
    )
    assert.deepEqual(
      Object.values(loadReleaseChanges(file))
        .flat()
        .map(change => change.id),
      stored.map(change => change.id),
    )
    await recordReleaseChanges(
      compareScans(
        [season()],
        [
          season({
            status: 'upgrade',
            best_group: 'Newer',
            releases: [release('Newer', { info_hashes: [hash('b')] })],
          }),
        ],
        { settingsChanged: true },
      ),
      file,
      '2026-11-27T10:00:00.000Z',
    )
    assert.equal(
      Object.values(loadReleaseChanges(file)).flat().length,
      1,
      'A baseline also records no recommendation change',
    )
  } finally {
    rmSync(file, { force: true })
  }
})

test('a notification describes the target, and lists it once, when it is an alternative', () => {
  const rows = [
    release('Encode', { kind: 'alt', target: true, quality: '1080p Encode', tags: ['HEVC'] }),
    release('Remux', { quality: '1080p Remux', tags: ['Remux'] }),
    release('Other', { kind: 'alt', quality: '720p' }),
  ]
  const fields = (releases: Release[]): Record<string, string> =>
    Object.fromEntries(
      discordMessageBody(
        season({ status: 'upgrade', best_group: releases[0].releaseGroup, releases }),
      ).embeds[0].fields.map((field: JsonObject) => [field.name, field.value]),
    )
  const announced = fields(rows)
  assert.match(announced['Upgrade to'], /^Encode · 1080p Encode/)
  assert.equal(announced.Tags, 'HEVC')
  assert.equal(announced.Alternatives, 'Other (720p)')
  const saved = fields([rows[1], { ...rows[0], target: undefined }])
  assert.match(saved['Upgrade to'], /^Remux · 1080p Remux/, 'Results saved without a target name the best release')
})

test('the notification for a regression says what happened instead of announcing a new release', async () => {
  const regression = discordMessageBody({ ...replaced(), regression: 'Your files changed: Best → Weekly' })
  assert.equal(regression.content, 'Show (S01) — no longer on its best release')
  assert.equal(regression.embeds[0].color, 0xed4245)
  assert.deepEqual(regression.embeds[0].fields[0], { name: 'What changed', value: 'Your files changed: Best → Weekly' })
  const nothingOffered = discordMessageBody({
    ...season({
      status: 'missing',
      have: ['Weekly'],
      best_group: null,
      releases: [release('Huge', { excluded_by: 'Over 5 GB per episode', excluded_kind: 'preferences' })],
      parts: [{ outcome: 'outside_preferences' }],
    }),
    regression: 'Your files changed: Best → Weekly',
  })
  assert.equal(nothingOffered.content, 'Show (S01) — no longer on its best release')
  assert.deepEqual(
    nothingOffered.embeds[0].fields.map((field: JsonObject) => [field.name, field.value]),
    [
      ['What changed', 'Your files changed: Best → Weekly'],
      ['Have', 'Weekly'],
    ],
  )
  const mismatch = discordMessageBody(season({ status: 'upgrade', releases: mismatchedBest() }))
  assert.equal(mismatch.content, 'Show (S01) — your Best files differ from the listed release')
  const offered = (changes: SeasonFields = {}) =>
    season({ status: 'upgrade', have: ['Weekly'], releases: [release('Best', { target: true })], ...changes })
  assert.equal(discordMessageBody(offered()).content, 'Show (S01) — upgrade available: Best')
  assert.equal(
    discordMessageBody({ ...offered(), new_best: ['BEST'] }).content,
    'Show (S01) — new best release Best',
    'Only a group SeaDex newly marks best is a new best release',
  )
  assert.equal(
    discordMessageBody({
      ...offered({ releases: [release('Remux'), release('Encode', { target: true })], best_group: 'Encode' }),
      new_best: ['Remux'],
    }).content,
    'Show (S01) — upgrade available: Encode',
    'A new best release the preferences do not pick is not the one announced',
  )
  const besideAlternative = (changes: Partial<Release>) =>
    offered({
      have: ['Old'],
      best_group: 'Remux',
      releases: [
        release('Remux', { target: true, ...changes }),
        release('Old', { kind: 'alt', ownership: 'mismatched' }),
      ],
    })
  assert.equal(
    discordMessageBody({ ...besideAlternative({}), new_best: ['Remux'] }).content,
    'Show (S01) — new best release Remux',
    'Files that never matched their own listing are not the news',
  )
  assert.equal(
    discordMessageBody(besideAlternative({})).content,
    'Show (S01) — your Old files differ from the listed release',
  )
  assert.equal(
    discordMessageBody({ ...offered({ releases: mismatchedBest() }), new_best: ['Best'] }).content,
    'Show (S01) — your Best files differ from the listed release',
    'A new best release you already hold in other files',
  )
  assert.equal(
    discordMessageBody({ ...replaced(), instance: 'uhd4k', instance_name: 'Sonarr 4K' }).embeds[0].author.name,
    'SeaDex · Sonarr 4K',
  )

  const sent: JsonObject[] = []
  const notify = (previous: ResultItem[], current: ResultItem[], options: { settingsChanged?: boolean } = {}) => {
    rmSync(NOTIFIED_FILE, { force: true })
    return autoNotifyNew(
      { ...DEFAULT_CONFIG, webhook: 'https://discord.test/hook' },
      current,
      compareScans(previous, current, options),
      async (_webhook, results) => {
        sent.push(...results)
        return results.length
      },
    )
  }
  assert.equal(await notify([season()], [replaced()]), 1)
  assert.equal(sent[0].regression, 'Your files changed: Best → Weekly')
  assert.equal(sent[0].change_details, undefined, 'The regression replaces the change details')
  await notify([season()], [replaced()], { settingsChanged: true })
  assert.equal(sent[1].regression, undefined)
  const newer = season({ status: 'upgrade', best_group: 'Newer', releases: [release('Newer')] })
  await notify([season()], [newer], { settingsChanged: true })
  assert.deepEqual(sent[2].change_details?.[0], 'Best release changed: Best → Newer')
  assert.deepEqual(sent[2].new_best, ['Newer'])
  await notify([], [newer])
  assert.equal(sent[3].change_details, undefined)
  assert.equal(sent[3].new_best, undefined)
  const cours = (second: string, extra: Release[] = []) =>
    season({
      status: 'upgrade',
      releases: [release('Best', { part: 'Cour 1' }), release(second, { part: 'Cour 2' }), ...extra],
      parts: [{ key: 'Cour 1' }, { key: 'Cour 2' }],
    })
  const alternatives = Array.from({ length: 6 }, (_, index) =>
    release(`Alt ${index}`, { part: 'Cour 1', kind: 'alt', quality: '' }),
  )
  await notify([cours('Best')], [cours('Newer', alternatives)])
  assert.deepEqual(sent[4].change_details, [
    'Cour 2 · Best release changed: Best → Newer',
    ...[0, 1, 2, 3, 4].map(index => `Cour 1 · New alternative: Alt ${index} (Nyaa)`),
  ])
})

test('upgrades of two titles on one AniList entry are announced apart, and none again when their keys change', async () => {
  rmSync(NOTIFIED_FILE, { force: true })
  const titled = (item: number, key = `Sonarr:42@${item}:1:Best`) =>
    season({ key, title: `Show ${item}`, library_key: `Sonarr:item${item}`, status: 'upgrade', have: ['Weekly'] })
  const announced = async (...results: ResultItem[]) => {
    const titles: string[] = []
    await autoNotifyNew(
      { ...DEFAULT_CONFIG, webhook: 'https://discord.test/hook' },
      results,
      compareScans([], results),
      async (_webhook, sent, onSent) => {
        for (const result of sent) {
          titles.push(result.title)
          onSent?.(result)
        }
        return sent.length
      },
    )
    return titles
  }
  assert.deepEqual(await announced(titled(1, 'Sonarr:42:1:Best')), ['Show 1'])
  assert.deepEqual(await announced(titled(1)), [], 'Announced by 3.8.0')
  assert.deepEqual(await announced(titled(1), titled(2)), ['Show 2'])
  assert.deepEqual(await announced(titled(2), titled(1)), [])
  assert.deepEqual(await announced(titled(3)), [], 'The title was added to Sonarr again')
})

describe('what a scan found that Discord has not been told', () => {
  const { quality, tags, size } = release('Best')
  const seadexListing = {
    releases: [{ group: 'Best', tracker: 'AB', best: true, quality, tags, dual_audio: false, size, torrents: [] }],
  }
  const best = () => season({ releases: [], parts: [{ settled: true, seadexListing }] })
  const lost = (changes: Partial<PartFixture> = {}) =>
    season({
      status: 'uncovered',
      have: ['Weekly'],
      local_size: 700,
      releases: [],
      parts: [{ outcome: 'private_only', seadexListing, ...changes }],
    })
  const config: Config = { ...DEFAULT_CONFIG, notify_enabled: true, webhook: 'https://discord.test/hook' }

  function discord() {
    rmSync(NOTIFIED_FILE, { force: true })
    let working = true
    const sent: string[] = []
    return {
      sent,
      down: () => (working = false),
      up: () => (working = true),
      scan: (previous: ResultItem, current: ResultItem, settings: Partial<Config> = {}) =>
        autoNotifyNew(
          { ...config, ...settings },
          [current],
          compareScans([previous], [current]),
          async (_webhook, results, onSent) => {
            if (!working) return 0
            for (const result of results) {
              sent.push(result.regression ?? 'upgrade')
              onSent?.(result)
            }
            return results.length
          },
        ),
    }
  }
  const NEWS = 'Your files changed: Best → Weekly'

  test('is sent by the next scan that can, once', async () => {
    const { sent, down, up, scan } = discord()
    down()
    await scan(best(), lost())
    up()
    await scan(lost(), lost())
    await scan(lost(), lost())
    assert.deepEqual(sent, [NEWS])
  })

  test('is dropped when the season is best again, is ignored, or notifications are off', async () => {
    for (const [current, settings] of [
      [best(), {}],
      [lost({ ignored: true }), {}],
      [lost(), { notify_enabled: false }],
    ] as const) {
      const { sent, down, up, scan } = discord()
      down()
      await scan(best(), lost())
      up()
      await scan(lost(), current, settings)
      await scan(current, lost())
      assert.deepEqual(sent, current.status === 'best' ? [NEWS] : [], 'Only a new loss is announced')
    }
  })

  test('a match corrected by hand from one anime to another is not announced', async () => {
    const { sent, scan } = discord()
    const corrected = season({
      key: 'Sonarr:77:1:Right',
      status: 'upgrade',
      anilist_id: 77,
      parts: [{ anilistId: 77 }],
      releases: [release('Right')],
      season_mapping_override: true,
      manual_match: [77],
    })
    await scan(season(), corrected)
    await scan(corrected, corrected)
    assert.deepEqual(sent, [])
  })
})
