import assert from 'node:assert/strict'
import { test } from 'node:test'
import { groupKey } from '../shared/season-parts.js'
import {
  partOwnership,
  seasonHoldings,
  type HeldCandidate,
  type PartHoldings,
  type SettlementRule,
  type Stretch,
} from '../server/part-ownership.js'
import type { LocalFile, ReleaseCandidate, SeasonScope } from '../server/types.js'

const gb = (count: number) => Math.round(count * 1024 ** 3)
const hash = (letter: string) => letter.repeat(40)

function candidate(
  group: string,
  sizes: number[],
  extra: Partial<ReleaseCandidate> = {},
  scope?: SeasonScope,
): HeldCandidate {
  const release: ReleaseCandidate = {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p Blu-ray',
    tags: [],
    size: sizes.reduce((sum, size) => sum + size, 0),
    file_count: sizes.length,
    info_hashes: [hash(group[0].toLowerCase())],
    is_best: true,
    source_files: sizes.map((length, index) => ({ name: `Show - S01E0${index + 1}.mkv`, length })),
    ...extra,
  }
  return scope ? { release, scope } : { release }
}

const filesOf = (group: string, sizes: number[]): LocalFile[] =>
  sizes.map((size, index) => ({ size, episodes: [index + 1], group }))

const BD = [gb(3), gb(3.1)]
const WEB = [gb(0.7), gb(0.8)]
const OTHER = [gb(2), gb(2.1)]

const DEFAULT_RULE: SettlementRule = { strict: false, acceptAlternatives: false }

interface Case {
  name: string
  holdings: Partial<PartHoldings>
  target: HeldCandidate
  alternatives?: HeldCandidate[]
  blocked?: boolean
  verify?: boolean
  rule?: Partial<SettlementRule>
  ownership: string[]
  settled: boolean
}

const bd = candidate('Best', BD)
const web = candidate('Best', WEB, { is_best: false, info_hashes: [hash('w')], quality: '1080p Web-DL' })
const other = candidate('Other', OTHER, { is_best: false })
const otherBest = candidate('Other', OTHER)
const smallBest = candidate('Best', WEB, { info_hashes: [hash('s')] })
const multiMovie = candidate(
  'Best',
  [gb(10), gb(12)],
  {
    source_files: [
      { name: 'Anime - 01.mkv', length: gb(10) },
      { name: 'Anime - 02.mkv', length: gb(12) },
    ],
  },
  { size: gb(12), file_count: 1, movie_file: { name: 'Anime - 02.mkv', length: gb(12) } },
)
const withCut = candidate(
  'Best',
  [gb(1.5), gb(2.9), gb(3.9)],
  {},
  {
    size: gb(1.5) + gb(2.9),
    file_count: 2,
    episode_files: [
      { file: { name: 'Show - 01.mkv', length: gb(1.5) }, episodes: [1] },
      { file: { name: 'Show - 02.mkv', length: gb(2.9) }, episodes: [2] },
    ],
    alternate_cuts: [{ file: { name: 'Show - 02 (Extended).mkv', length: gb(3.9) }, episodes: [2] }],
  },
)
const split = candidate(
  'Best',
  [gb(1.5), gb(0.4), gb(1)],
  {},
  {
    size: gb(2.9),
    file_count: 2,
    missing_episodes: [],
    episode_files: [
      { file: { name: 'Show 01.mkv', length: gb(1.5) }, episodes: [1] },
      { file: { name: 'Show 02 Part 1.mkv', length: gb(0.4) }, episodes: [2] },
      { file: { name: 'Show 02 Part 2.mkv', length: gb(1) }, episodes: [2] },
    ],
  },
)
const splitByTitle = candidate(
  'Best',
  [gb(1), gb(1.2), gb(1.5)],
  {},
  {
    size: gb(3.7),
    file_count: 2,
    missing_episodes: [],
    episode_files: [
      { file: { name: 'Show 01.mkv', length: gb(1) }, episodes: [1], piece: true },
      { file: { name: 'Show 02.mkv', length: gb(1.2) }, episodes: [1], piece: true },
      { file: { name: 'Show 03.mkv', length: gb(1.5) }, episodes: [2] },
    ],
  },
)
const holdingBoth = (second: number) => ({
  episodes: [1, 2],
  episodesByGroup: new Map([['best', new Set([1, 2])]]),
  files: filesOf('Best', [gb(1.5), second]),
  named: ['Best'],
  partial: ['Best'],
})

const cases: Case[] = [
  {
    name: 'a group holding every episode by name owns its release when no sizes say otherwise',
    holdings: { named: ['Best'], partial: ['Best'] },
    target: bd,
    ownership: ['named'],
    settled: true,
  },
  {
    name: 'files matching the release byte for byte verify it, whatever they are named',
    holdings: { files: filesOf('', BD) },
    target: bd,
    ownership: ['verified'],
    settled: true,
  },
  {
    name: "the group's other release held byte for byte leaves its best release held as a sibling",
    holdings: { files: filesOf('Best', WEB), named: ['Best'], partial: ['Best'] },
    target: bd,
    alternatives: [web],
    ownership: ['sibling', 'verified'],
    settled: false,
  },
  {
    name: "the group's other release settles the part when alternatives are accepted",
    holdings: { files: filesOf('Best', WEB), named: ['Best'], partial: ['Best'] },
    target: bd,
    alternatives: [web],
    rule: { acceptAlternatives: true },
    ownership: ['sibling', 'verified'],
    settled: true,
  },
  {
    name: "a group's files whose sizes differ from what it lists are a mismatch",
    holdings: { files: filesOf('Best', [gb(3), gb(2.9)]), named: ['Best'], partial: ['Best'] },
    target: bd,
    ownership: ['mismatched'],
    settled: false,
  },
  {
    name: 'a group holding only some episodes holds the release partially',
    holdings: { named: [], partial: ['Best'] },
    target: bd,
    ownership: ['partial'],
    settled: false,
  },
  {
    name: 'with the file check off, names decide whatever the sizes are',
    holdings: { files: filesOf('Best', [gb(3), gb(2.9)]), named: ['Best'], partial: ['Best'] },
    target: bd,
    verify: false,
    ownership: ['named'],
    settled: true,
  },
  {
    name: "a part of several whose episodes are not known is judged by names, as its files can't be told apart",
    holdings: { files: filesOf('Best', [gb(3), gb(2.9)]), wholeSeason: false, named: ['Best'], partial: ['Best'] },
    target: bd,
    ownership: ['named'],
    settled: true,
  },
  {
    name: 'an alternative held by name does not settle the part',
    holdings: { named: ['Other'], partial: ['Other'] },
    target: bd,
    alternatives: [other],
    ownership: ['none', 'named'],
    settled: false,
  },
  {
    name: 'the target settles the part, whatever its kind',
    holdings: { named: ['Other'], partial: ['Other'] },
    target: other,
    alternatives: [bd],
    ownership: ['named', 'none'],
    settled: true,
  },
  {
    name: 'in strict mode only the target settles the part, not another best release',
    holdings: { named: ['Other'], partial: ['Other'] },
    target: bd,
    alternatives: [otherBest],
    rule: { strict: true },
    ownership: ['none', 'named'],
    settled: false,
  },
  {
    name: "in strict mode, the group's other best release held byte for byte leaves the target wanted",
    holdings: { files: filesOf('Best', WEB), named: ['Best'], partial: ['Best'] },
    target: bd,
    alternatives: [smallBest],
    rule: { strict: true },
    ownership: ['sibling', 'verified'],
    settled: false,
  },
  {
    name: 'without strict mode, either best release of the group settles the part',
    holdings: { files: filesOf('Best', WEB), named: ['Best'], partial: ['Best'] },
    target: bd,
    alternatives: [smallBest],
    ownership: ['sibling', 'verified'],
    settled: true,
  },
  {
    name: 'strict mode with every release excluded falls back to the best releases settling the part',
    holdings: { named: ['Other'], partial: ['Other'] },
    target: bd,
    alternatives: [otherBest],
    blocked: true,
    rule: { strict: true },
    ownership: ['none', 'named'],
    settled: true,
  },
  {
    name: "a movie's season scope verifies the movie's own file",
    holdings: { files: [{ size: gb(12), episodes: [], group: '' }] },
    target: multiMovie,
    ownership: ['verified'],
    settled: true,
  },
  {
    name: 'holding another movie of a multi-movie torrent reads as a mismatch',
    holdings: { files: [{ size: gb(10), episodes: [], group: 'Best' }], named: ['Best'], partial: ['Best'] },
    target: multiMovie,
    ownership: ['mismatched'],
    settled: false,
  },
  {
    name: 'holding an alternate cut of an episode from the season scope verifies the release',
    holdings: {
      episodes: [1, 2],
      episodesByGroup: new Map([['best', new Set([1, 2])]]),
      files: filesOf('Best', [gb(1.5), gb(3.9)]),
      named: ['Best'],
      partial: ['Best'],
    },
    target: withCut,
    ownership: ['verified'],
    settled: true,
  },
  {
    name: 'an episode split over two files is held by the larger, the one Sonarr keeps',
    holdings: holdingBoth(gb(1)),
    target: split,
    ownership: ['verified'],
    settled: true,
  },
  {
    name: 'the smaller file of a split episode leaves the release partially held, not mismatched',
    holdings: holdingBoth(gb(0.4)),
    target: split,
    ownership: ['partial'],
    settled: false,
  },
  {
    name: 'the files of an episode split without a word in their names are held the same way, by the larger',
    holdings: { ...holdingBoth(gb(1.5)), files: filesOf('Best', [gb(1.2), gb(1.5)]) },
    target: splitByTitle,
    ownership: ['verified'],
    settled: true,
  },
  {
    name: 'and only partially by the smaller',
    holdings: { ...holdingBoth(gb(1.5)), files: filesOf('Best', [gb(1), gb(1.5)]) },
    target: splitByTitle,
    ownership: ['partial'],
    settled: false,
  },
  {
    name: 'an episode known only by its group name keeps a release from reading as verified',
    holdings: {
      episodes: [1, 2],
      episodesByGroup: new Map([['best', new Set([1, 2])]]),
      files: [{ size: BD[0], episodes: [1], group: 'Best' }],
      named: ['Best'],
      partial: ['Best'],
    },
    target: bd,
    ownership: ['named'],
    settled: true,
  },
  {
    name: 'a release held in its other cut is held when the cut it would download has no recorded size',
    holdings: { files: filesOf('', [gb(3.9)]) },
    target: candidate('Best', [], {
      info_hashes: [],
      source_files: [
        { name: 'Show - 01.mkv', length: 0 },
        { name: 'Show - 01 (Extended).mkv', length: gb(3.9) },
      ],
      selected_files: ['Show - 01.mkv'],
    }),
    ownership: ['verified'],
    settled: true,
  },
]

for (const {
  name,
  holdings,
  target,
  alternatives = [],
  blocked = false,
  verify = true,
  rule,
  ownership,
  settled,
} of cases)
  test(name, () => {
    const candidates = [target, ...alternatives]
    const owned = partOwnership({ wholeSeason: true, named: [], partial: [], size: 0, ...holdings }, verify).settle(
      {
        candidates,
        target: blocked ? undefined : target,
        isBest: item => Boolean(item.release.is_best),
      },
      { ...DEFAULT_RULE, ...rule },
    )
    assert.deepEqual(
      candidates.map(item => owned.ownership(item)),
      ownership,
    )
    assert.equal(owned.settled, settled)
  })

test('the groups a part is held by leave out a group whose files are its other release, and add a verified one', () => {
  const owned = partOwnership(
    { files: filesOf('Best', WEB), wholeSeason: true, named: ['Best', 'Other'], partial: ['Best', 'Other'], size: 0 },
    true,
  ).settle({ candidates: [bd, web], target: bd, isBest: item => Boolean(item.release.is_best) }, DEFAULT_RULE)
  assert.deepEqual([...owned.heldGroups], ['other'])
  const verified = partOwnership(
    { files: filesOf('', BD), wholeSeason: true, named: [], partial: [], size: 0 },
    true,
  ).settle({ candidates: [bd], target: bd, isBest: item => Boolean(item.release.is_best) }, DEFAULT_RULE)
  assert.deepEqual([...verified.heldGroups], ['best'])
})

test('a group is not a holder when its files differ from its release, or are an alternative of it', () => {
  const isBest = (item: HeldCandidate) => Boolean(item.release.is_best)
  const named = { wholeSeason: true, named: ['Best'], partial: ['Best'], size: 0 }
  const differing = partOwnership({ ...named, files: filesOf('Best', OTHER) }, true)
  assert.deepEqual([...differing.settle({ candidates: [bd], target: bd, isBest }, DEFAULT_RULE).heldGroups], [])

  const byEpisode = { episodes: [1, 2], episodesByGroup: new Map([['best', new Set([1, 2])]]) }
  const alternative = partOwnership({ ...named, ...byEpisode, files: filesOf('Best', WEB) }, true)
  const owned = alternative.settle({ candidates: [bd, web], target: bd, isBest }, DEFAULT_RULE)
  assert.equal(owned.ownership(web), 'verified')
  assert.deepEqual([...owned.heldGroups], [])
})

test('public-tracker filtering keeps owned private releases and partial holds beside public options', () => {
  const privateBest = candidate('Priv', BD, { tracker: 'AB', info_hashes: [] })
  const publicAlt = candidate('Pub', OTHER, { is_best: false, info_hashes: [hash('b')] })
  const wholeOwnedUnnamed = partOwnership(
    { files: filesOf('', BD), wholeSeason: true, named: [], partial: [], size: 0 },
    true,
  )
  assert.deepEqual(wholeOwnedUnnamed.listedInPublicMode([privateBest, publicAlt]), [privateBest, publicAlt])

  const wholeMismatched = partOwnership(
    { files: filesOf('Priv', [gb(3), gb(2.9)]), wholeSeason: true, named: ['Priv'], partial: ['Priv'], size: 0 },
    true,
  )
  assert.deepEqual(wholeMismatched.listedInPublicMode([privateBest, publicAlt]), [publicAlt])
  assert.deepEqual(wholeMismatched.listedInPublicMode([privateBest]), [])

  const partial = partOwnership(
    {
      episodes: [1, 2],
      episodesByGroup: new Map([['priv', new Set([1])]]),
      files: [{ size: BD[0], episodes: [1], group: 'Priv' }],
      wholeSeason: true,
      named: [],
      partial: ['Priv'],
      size: 0,
    },
    true,
  )
  assert.deepEqual(partial.listedInPublicMode([privateBest, publicAlt]), [privateBest, publicAlt])
  assert.deepEqual(partial.listedInPublicMode([privateBest]), [])

  const firstEpisodeOnly: HeldCandidate = {
    release: candidate('Priv', [BD[0]], { tracker: 'AB', info_hashes: [] }).release,
    scope: { size: BD[0], file_count: 1, missing_episodes: [2] },
  }
  assert.deepEqual(
    partial.listedInPublicMode([firstEpisodeOnly]),
    [firstEpisodeOnly],
    'A release that covers only episode 1 is held in full',
  )
})

const episodes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

test('each part is held by the release groups holding its own episodes, and sized by their files', () => {
  const groups = { ABdex: episodes(1, 12), LostYears: episodes(13, 25), NAN0: [13, 14, 15] }
  const { holdings, precise } = seasonHoldings(
    {
      groups: Object.keys(groups),
      size: 250,
      groups_by_episode: groups,
      sizes_by_episode: Object.fromEntries(episodes(1, 25).map(episode => [episode, 10])),
    },
    [
      { episodeCount: 12, episodeNumbers: episodes(1, 12) },
      { episodeCount: 13, episodeNumbers: episodes(13, 25) },
    ],
  )
  assert.equal(precise, true)
  assert.deepEqual(
    holdings.map(({ named, partial, size, episodeNumbers }) => [named, partial, size, episodeNumbers?.length]),
    [
      [['ABdex'], ['ABdex'], 120, 12],
      [['LostYears'], ['LostYears', 'NAN0'], 130, 13],
    ],
  )
  assert.ok(holdings.every(part => !part.wholeSeason))
})

test("without groups or sizes per episode, every part is held by the season's groups and given its share of the size", () => {
  const { holdings, precise } = seasonHoldings({ groups: ['Group'], size: 2500 }, [
    { episodeCount: 12 },
    { episodeCount: 13 },
  ])
  assert.equal(precise, false)
  assert.deepEqual(
    holdings.map(({ named, partial, size }) => [named, partial, size]),
    [
      [['Group'], ['Group'], 1200],
      [['Group'], ['Group'], 1300],
    ],
  )
})

test('without groups per episode, every part is still sized by its own files', () => {
  const { holdings, precise } = seasonHoldings({ groups: [], size: 60, sizes_by_episode: { 1: 10, 2: 20, 3: 30 } }, [
    { episodeCount: 2 },
    { episodeCount: 2 },
  ])
  assert.equal(precise, false)
  assert.deepEqual(
    holdings.map(({ size }) => size),
    [30, 30],
  )
})

test("a season's only part is the whole season, and takes the season's files and size", () => {
  const files = filesOf('Best', BD)
  const { holdings } = seasonHoldings(
    {
      groups: ['Best'],
      size: 999,
      groups_by_episode: { Best: [1, 2] },
      sizes_by_episode: { 1: 100, 2: 200 },
      files,
    },
    [{ episodeCount: 2, episodeNumbers: [1, 2] }],
  )
  assert.deepEqual(holdings, [
    {
      files,
      episodeNumbers: [1, 2],
      episodes: [1, 2],
      episodesByGroup: new Map([['best', new Set([1, 2])]]),
      sizesByEpisode: new Map([
        [1, 100],
        [2, 200],
      ]),
      wholeSeason: true,
      named: ['Best'],
      partial: ['Best'],
      size: 999,
    },
  ])
})

const FIRST = [gb(1), gb(1.1)]
const WHOLE = [gb(0.5), gb(0.6), gb(0.7), gb(0.8)]
const firstBest = candidate(
  'Knights',
  FIRST,
  {},
  { size: FIRST[0] + FIRST[1], file_count: 2, missing_episodes: [3, 4] },
)
const wholeAlt = candidate('Whole', WHOLE, { is_best: false })
const STRETCHES: Stretch[] = [
  { episodes: [1, 2], target: firstBest, isBest: item => item === firstBest, dormant: false },
  { episodes: [3, 4], target: wholeAlt, isBest: item => item === wholeAlt, dormant: false },
]

function mixedOwnership(
  byGroup: Record<string, number[]>,
  {
    files,
    rule,
    stretches = STRETCHES,
  }: { files?: LocalFile[]; rule?: Partial<SettlementRule>; stretches?: Stretch[] } = {},
) {
  return partOwnership(
    {
      wholeSeason: true,
      episodes: [1, 2, 3, 4],
      episodesByGroup: new Map(Object.entries(byGroup).map(([group, held]) => [groupKey(group), new Set(held)])),
      named: Object.keys(byGroup).filter(group => byGroup[group].length === 4),
      partial: Object.keys(byGroup),
      size: 0,
      ...(files ? { files } : {}),
    },
    true,
  ).settle(
    {
      candidates: [firstBest, wholeAlt],
      target: firstBest,
      isBest: item => Boolean(item.release.is_best),
      stretches,
    },
    { ...DEFAULT_RULE, ...rule },
  )
}

test('a release covering a stretch of the part is held when the library holds every episode it covers', () => {
  const owned = mixedOwnership({ Knights: [1, 2], Whole: [3, 4] })
  assert.deepEqual([owned.ownership(firstBest), owned.ownership(wholeAlt)], ['named', 'partial'])
  assert.equal(owned.settled, true)
})

test('the alternative held for the best release’s episodes leaves the part unsettled', () => {
  assert.equal(mixedOwnership({ Whole: [1, 2, 3, 4] }).settled, false)
  assert.equal(mixedOwnership({ Knights: [1, 2], Other: [3, 4] }).settled, false)
  assert.equal(mixedOwnership({ Knights: [1], Whole: [2, 3, 4] }).settled, false)
})

test('the alternative settles the best release’s episodes too when alternatives are accepted', () => {
  assert.equal(mixedOwnership({ Whole: [1, 2, 3, 4] }, { rule: { acceptAlternatives: true } }).settled, true)
})

test('in strict mode each episode is settled by its own stretch’s target only', () => {
  const strictly = { rule: { strict: true } }
  assert.equal(mixedOwnership({ Knights: [1, 2], Whole: [3, 4] }, strictly).settled, true)
  const otherLead = STRETCHES.map(stretch => (stretch.episodes[0] === 3 ? { ...stretch, target: otherBest } : stretch))
  assert.equal(mixedOwnership({ Knights: [1, 2], Whole: [3, 4] }, { ...strictly, stretches: otherLead }).settled, false)
})

test('episodes no allowed release covers are not held against the part, unless nothing else is settled', () => {
  const dormant = STRETCHES.map(stretch =>
    stretch.episodes[0] === 1 ? { ...stretch, target: undefined, dormant: true } : stretch,
  )
  assert.equal(mixedOwnership({ Whole: [3, 4] }, { stretches: dormant }).settled, true)
  assert.equal(mixedOwnership({}, { stretches: dormant }).settled, false)
})

test('a part no allowed release covers is settled only when every covered episode is held', () => {
  const dormant = STRETCHES.map(stretch => ({ ...stretch, target: undefined, dormant: true }))
  assert.equal(mixedOwnership({ Knights: [1], Old: [2, 3, 4] }, { stretches: dormant }).settled, false)
  assert.equal(mixedOwnership({ Knights: [1, 2], Old: [3, 4] }, { stretches: dormant }).settled, false)
  assert.equal(mixedOwnership({ Knights: [1, 2], Whole: [3, 4] }, { stretches: dormant }).settled, true)
})

test('files matching a stretch release byte for byte verify it, though other files fill the rest of the part', () => {
  const files: LocalFile[] = [
    ...FIRST.map((size, index) => ({ size, episodes: [index + 1], group: 'Knights' })),
    ...WHOLE.slice(2).map((size, index) => ({ size, episodes: [index + 3], group: 'Whole' })),
  ]
  const owned = mixedOwnership({ Knights: [1, 2], Whole: [3, 4] }, { files })
  assert.equal(owned.ownership(firstBest), 'verified')
  assert.equal(owned.settled, true)
})

test('without groups named per episode, each release is judged on the whole part as before', () => {
  const owned = partOwnership(
    { wholeSeason: true, episodes: [1, 2, 3, 4], named: ['Knights', 'Whole'], partial: ['Knights', 'Whole'], size: 0 },
    true,
  ).settle(
    {
      candidates: [firstBest, wholeAlt],
      target: firstBest,
      isBest: item => Boolean(item.release.is_best),
      stretches: STRETCHES,
    },
    DEFAULT_RULE,
  )
  assert.deepEqual([owned.ownership(firstBest), owned.ownership(wholeAlt)], ['named', 'named'])
  assert.equal(owned.settled, true)
})
