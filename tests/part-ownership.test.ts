import assert from 'node:assert/strict'
import { test } from 'node:test'
import { groupKey } from '../shared/season-parts.js'
import {
  partOwnership,
  type Stretch,
  seasonHoldings,
  type PartHoldings,
  type PartListing,
  type SettlementRule,
} from '../server/part-ownership.js'
import type { LocalFile, ReleaseCandidate } from '../server/types.js'

const gb = (count: number) => Math.round(count * 1024 ** 3)
const hash = (letter: string) => letter.repeat(40)

function release(group: string, sizes: number[], extra: Partial<ReleaseCandidate> = {}): ReleaseCandidate {
  return {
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
}

const filesOf = (group: string, sizes: number[]): LocalFile[] =>
  sizes.map((size, index) => ({ size, episodes: [index + 1], group }))

const BD = [gb(3), gb(3.1)]
const WEB = [gb(0.7), gb(0.8)]
const OTHER = [gb(2), gb(2.1)]

const DEFAULT_RULE: SettlementRule = { strict: false, acceptAlternatives: false, verify: true }

interface Case {
  name: string
  holdings: Partial<PartHoldings>
  target: ReleaseCandidate
  alternatives?: ReleaseCandidate[]
  listing?: Partial<PartListing>
  rule?: Partial<SettlementRule>
  /** The ownership of the target, then of each alternative. */
  ownership: string[]
  settled: boolean
}

const bd = release('Best', BD)
const web = release('Best', WEB, { is_best: false, info_hashes: [hash('w')], quality: '1080p Web-DL' })
const other = release('Other', OTHER, { is_best: false })
const otherBest = release('Other', OTHER)
const smallBest = release('Best', WEB, { info_hashes: [hash('s')] })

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
    rule: { verify: false },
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
    name: 'the target that took the place of an unreachable release settles the part, whatever its kind',
    holdings: { named: ['Other'], partial: ['Other'] },
    target: other,
    alternatives: [bd],
    listing: { replacedUnreachable: true },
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
    listing: { blocked: true },
    rule: { strict: true },
    ownership: ['none', 'named'],
    settled: true,
  },
]

for (const { name, holdings, target, alternatives = [], listing, rule, ownership, settled } of cases)
  test(name, () => {
    const owned = partOwnership(
      { wholeSeason: true, named: [], partial: [], size: 0, ...holdings },
      {
        target,
        alternatives,
        blocked: false,
        replacedUnreachable: false,
        isBest: candidate => Boolean(candidate.is_best),
        ...listing,
      },
      { ...DEFAULT_RULE, ...rule },
    )
    assert.deepEqual(
      [target, ...alternatives].map(candidate => owned.ownership(candidate)),
      ownership,
    )
    assert.equal(owned.settled, settled)
  })

test('the groups a part is held by leave out a group whose files are its other release, and add a verified one', () => {
  const owned = partOwnership(
    { files: filesOf('Best', WEB), wholeSeason: true, named: ['Best', 'Other'], partial: ['Best', 'Other'], size: 0 },
    { target: bd, alternatives: [web], blocked: false, replacedUnreachable: false, isBest: c => Boolean(c.is_best) },
    DEFAULT_RULE,
  )
  assert.deepEqual([...owned.heldGroups], ['other'])
  const verified = partOwnership(
    { files: filesOf('', BD), wholeSeason: true, named: [], partial: [], size: 0 },
    { target: bd, alternatives: [], blocked: false, replacedUnreachable: false, isBest: c => Boolean(c.is_best) },
    DEFAULT_RULE,
  )
  assert.deepEqual([...verified.heldGroups], ['best'])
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

// Black Clover's shape, four episodes long: the best release covers episodes 1–2, the alternative all four.
const FIRST = [gb(1), gb(1.1)]
const WHOLE = [gb(0.5), gb(0.6), gb(0.7), gb(0.8)]
const firstBest = release('Knights', FIRST)
const wholeAlt = release('Whole', WHOLE, { is_best: false })
const COVERED = new Map([
  [firstBest, new Set([1, 2])],
  [wholeAlt, new Set([1, 2, 3, 4])],
])
/** The stretches as the pick gives them: the best release leads 1–2, and the alternative stands in as best past them. */
const STRETCHES: Stretch[] = [
  { episodes: [1, 2], target: firstBest, replacedUnreachable: false, isBest: c => c === firstBest, dormant: false },
  { episodes: [3, 4], target: wholeAlt, replacedUnreachable: false, isBest: c => c === wholeAlt, dormant: false },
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
    {
      target: firstBest,
      alternatives: [wholeAlt],
      blocked: false,
      replacedUnreachable: false,
      isBest: candidate => Boolean(candidate.is_best),
      covered: candidate => COVERED.get(candidate),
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
    {
      target: firstBest,
      alternatives: [wholeAlt],
      blocked: false,
      replacedUnreachable: false,
      isBest: candidate => Boolean(candidate.is_best),
      covered: candidate => COVERED.get(candidate),
      stretches: STRETCHES,
    },
    DEFAULT_RULE,
  )
  assert.deepEqual([owned.ownership(firstBest), owned.ownership(wholeAlt)], ['named', 'named'])
  assert.equal(owned.settled, true)
})
