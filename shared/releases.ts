import { boundedMemo } from './bounded-memo.js'
import type { ListedFile } from './file-summaries.js'
import { INFO_HASH_PATTERN } from './ids.js'
import { sameGroup } from './season-parts.js'
import { getOrCreate } from './maps.js'

export function releaseIdentity(release: {
  part?: string
  releaseGroup: string
  tracker: string
  info_hashes: string[]
  selected_files?: string[]
}): string {
  return JSON.stringify([
    release.part || '',
    release.releaseGroup,
    release.tracker,
    release.info_hashes.map(hash => hash.toLowerCase()).sort(),
    [...(release.selected_files || [])].sort(),
  ])
}

export function bundledSpecialLabel(special: { episode: number; title?: string }): string {
  const number = `S00E${String(special.episode).padStart(2, '0')}`
  return special.title ? `${number} ${special.title}` : number
}

export const VIDEO_FILE = /\.(?:mkv|mp4|avi|m4v|ts|webm)$/i

export const CREDITLESS =
  /(?<![A-Za-z])NC(?:OP|ED)|(?<![A-Za-z[])NC(?![A-Za-z-])|(?<![A-Za-z[])NC[ ._-](?:OP|ED|Avant|Prologue|Epilogue)(?![A-Za-z])|(?<![A-Za-z])(?:Creditless|Textless|Non[ ._-]?Credit)(?![a-z])|(?<![A-Za-z])Clean[ ._-]?(?:OP|ED|Opening|Ending)(?![A-Za-z])/i

export interface ParsedEpisode {
  episode: number
  season: number | null
  explicit: boolean
  last?: number
  piece?: string
}

const AUDIO_CHANNELS =
  /\b(?:E-?AC-?3|AC-?3|DDP?\+?|DD\+|AAC(?:-LC)?|FLAC|Opus|DTS(?:-HD)?(?:[ .-]?(?:MA|HRA|X))?|TrueHD|Atmos|L?PCM|MP3|Vorbis)[ ._-]?\d\.\d\b/gi

const SEASON_NUMBER =
  /(?<!(?:\d(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|final)[ ._])\bSeason[ ._]?\d{1,2}\b/gi

const ENCODE_NUMBERS = /(?<![\d.v])[1-9]\.[01](?![\d])|\b[hx][ .]?26[45]\b|\b\d{1,2}[ -]?bits?\b|\b\d{2}\.\d{2,3}\b/gi

const ENCODE_WORD =
  '(?<![A-Za-z0-9])(?:[xh][ .]?26[45]|HEVC|AVC|AV1|Hi10P?|Main10|\\d{3,4}[pi]|(?:HD|TV|WEB)-?(?:Rip|DL)|(?:BD|DVD)(?:-?(?:Rip|Remux))?|Remux|Blu-?Ray|UHD|4K|HDR|SDR|DV|VP9|FLAC|AAC|E?-?AC-?3|DDP?|DTS|TrueHD|L?PCM|Opus)(?![A-Za-z])'
// All four letters, so that "10a" is not read as the whole episode where "10b" is taken for a bit depth.
const BIT_DEPTH = new RegExp(
  `(?<![A-Za-z0-9])(?:1[026]|24|32)[a-d](?![A-Za-z0-9])(?:(?<=${ENCODE_WORD}.*[\\s._-]\\d+[a-d])|(?=[\\s._-]+${ENCODE_WORD}))`,
  'gi',
)

export const BRACKETED = /\[[^\]]*\]|\([^)]*\)/g

const SPACED_NUMBER = /(?<![^\s_-])(\d{1,4}(?:\.\d(?!\d))?)(?!\.?\d)(?:[ _]?[vV]\d{1,2}(?:\.\d)?)?(?![^\s._-])/g

const DOTTED_NUMBER = /(?<![^\s._-])(\d{1,4})(?!\d)(?:[._]?[vV]\d{1,2})?(?![^\s._-])/g

const LETTERED_NUMBER = /(?<![^\s._-])(\d{2,4})[a-d](?:[ ._]?v\d{1,2})?(?![^\s._-])/g

const BONUS_BEFORE_NUMBER =
  /(?<![A-Za-z])(?:OP|ED|Opening|Ending|PV|CM|(?:BD|DVD)?[ ._-]?Menu|Vol(?:ume)?\.?|Preview|Trailer|Promo|Teaser|Spot|Logo|MV|Interview|Omake|Extras?|Bonus|Dramas?|Disc)[\s._#-]*$/i

const BONUS_AFTER_NUMBER = /^[a-d]?[\s._-]*(?:Preview|Trailer|(?:Picture|Audio)[\s._-]?Drama|Commentary)(?![A-Za-z])/i

const SEASON_TAG = /(?<![A-Za-z0-9])S(\d{1,2})[\s_]+-[\s_]*$/

const JOINED_EPISODES = /(?<![^\s_-])(\d{2,4})(?:v\d{1,2})?[+&-](\d{2,4})(?:v\d{1,2})?(?![^\s._-])/g
const DASHED_EPISODES = /(?<![^\s_-])(\d{2,4})(?:v\d{1,2})?[\s_]+-[\s_]+(\d{2,4})(?:v\d{1,2})?[\s_]*$/

const SET_APART = /(?<=[\s_]-[\s_]+)(\d{2,4})(?:[ _]?[vV]\d{1,2})?(?=[\s_]+-[\s_])/
const DASH_BEFORE = /[\s_]-[\s_]*$/
const DASH_AFTER = /^[\s_]*-[\s_]/
const JOINED_TO_BRACKET = /[\])]-$/
const TWO_DIGITS = /^\d{2,}/
const BRACKETED_EPISODE = /\[(\d{1,4})(?:v\d{1,2})?(?:-(\d{1,4})(?:v\d{1,2})?)?[\](]/

export const PATH_SEPARATOR = /[\\/]/

const SEASON_EPISODE =
  /S(\d{1,3})(?:[ ._]|[ _]+-[ _]+)?EP?(\d{1,3}(?:\.5(?=(?:v\d{1,2})?(?:[ ._[\]()-]|E\d|$))|\.\d(?=(?:v\d{1,2})?(?:[ [\]()]|$)))?)/i
const FURTHER_EPISODE = /^(?:v\d{1,2})?-?E(\d{1,3})(?!\d)/i
const NEXT_EPISODE = /^(?:v\d{1,2})?(?:(?:[+ ._]|-S(\d{1,3}))E|[+-])(\d{2,3})(?=v\d|[^A-Za-z0-9]|$)/i
const CROSSED_EPISODE = /(?<![^\s._-])(\d{1,2})x(\d{2,3})(?=[a-d]?(?:v\d{1,2})?(?:[\s._-]|$))/
const LABEL_WITHOUT_S = /(?<![^\s._-])(\d{1,2})E(\d{2,3})(?:v\d{1,2})?(?![^\s._-])/
const LABEL_WITHOUT_E = /(?<![^\s._-])S(?!19|20)(\d{2})(\d{2})(?:v\d{1,2})?(?![^\s._-])/i
const WORDED_EPISODE =
  /(?<![A-Za-z])(?:[EÉ]pisode|Ep\.?)\s*[._-]*\s*(\d{1,3}(?:\.\d)?)(?=[a-d]?(?:v\d{1,2})?(?:[ ._[\]()-]|$))/i
const BARE_EPISODE = /(?<![^\s._-])E(\d{2,3})(?=[a-d]?(?:v\d{1,2})?(?:[\s._'-]|$))/

const ABSOLUTE_BESIDE = /^[\s._-]*[([](\d{2,4})[)\]]/

const LETTERED_PIECE = /^([a-d])(?=(?:v\d{1,2})?(?![A-Za-z0-9]))/i
const NUMBERED_PIECE = /^(?:[ _]?v\d{1,2})?[\s._]+[([]?Part[\s._]*(\d)(?!\d)/i

/** Only what directly follows the number: "S01E30 - Part 1" is an episode's title. */
function pieceAfter(rest: string): Pick<ParsedEpisode, 'piece'> {
  const piece = (rest.match(LETTERED_PIECE) ?? rest.match(NUMBERED_PIECE))?.[1]
  return piece ? { piece: piece.toLowerCase() } : {}
}

const LEADING_TAGS = /^(?:\s*(?:\[[^\]]*\]|\([^)]*\)))+/
const TRAILING_SEPARATORS = /[\s._-]+$/
const TRAILING_VERSION = /(?<=\d)[ ._]?[[(]?v\d{1,2}[\])]?(?=[\s._[(-]*$)/i

// Taken for an episode only where the name has no other number.
const PICTURE_HEIGHT = /^(?:480|540|576|720)$/

const isYear = (digits: string): boolean => digits.length === 4 && Number(digits) >= 1900 && Number(digits) <= 2099

const blank = (text: string, pattern: RegExp): string => text.replace(pattern, match => ' '.repeat(match.length))

function furtherEpisodes(rest: string, season: number, first: number): { last: number; length: number } {
  let last = first
  let length = 0
  for (;;) {
    const joined = rest.slice(length).match(FURTHER_EPISODE)
    const next = joined ? null : rest.slice(length).match(NEXT_EPISODE)
    // A title can follow the same way, as in "S01E23-100 Spectacular Dances".
    if (next && (Number(next[2]) !== last + 1 || (next[1] && Number(next[1]) !== season))) break
    if (!joined && !next) break
    last = Number(joined ? joined[1] : next![2])
    length += (joined ?? next!)[0].length
  }
  return { last, length }
}

const setApart = (untagged: string) => {
  const found = untagged.match(SET_APART)
  return found && !isYear(found[1]) ? found : null
}

function locateUnlabelled(stem: string): { index: number; digits: string; last?: number; separated?: boolean } | null {
  // Each step blanks text to its own length, so a number keeps its place in the name.
  const tagged = blank(blank(blank(stem, AUDIO_CHANNELS), SEASON_NUMBER), ENCODE_NUMBERS)
  const untagged = blank(tagged, BRACKETED)
  const numbersIn = (text: string, pattern: RegExp) =>
    [...text.matchAll(pattern)]
      .filter(match => !isYear(match[1]))
      .map(match => ({
        index: match.index,
        digits: match[1],
        dashed: DASH_BEFORE.test(untagged.slice(0, match.index)),
        leads: !untagged.slice(0, match.index).trim() && DASH_AFTER.test(untagged.slice(match.index + match[0].length)),
        ends:
          !untagged.slice(match.index + match[0].length).trim() &&
          !JOINED_TO_BRACKET.test(tagged.slice(0, match.index)),
      }))
  const numbers = numbersIn(untagged, /\s/.test(stem) ? SPACED_NUMBER : DOTTED_NUMBER)
  const lettered = numbersIn(blank(blank(stem, BRACKETED), BIT_DEPTH), LETTERED_NUMBER)
  const lastFirst = [...numbers].reverse()
  const apart = setApart(untagged)
  const chosen =
    numbers.find(number => number.index === apart?.index) ||
    numbers.find(number => number.dashed && number.ends) ||
    numbers.find(number => number.leads) ||
    lettered.find(
      ({ dashed, leads, index }) =>
        (dashed || leads) && !numbers.some(other => other.index < index && TWO_DIGITS.test(other.digits)),
    ) ||
    numbers.find(number => number.dashed) ||
    lastFirst.find(number => TWO_DIGITS.test(number.digits)) ||
    lastFirst[0]
  const consecutive = (first: string, last: string) =>
    first.length === last.length && Number(last) === Number(first) + 1 && !isYear(first)
  const dashedPair = untagged.match(DASHED_EPISODES)
  const pair = [...untagged.matchAll(JOINED_EPISODES), ...(dashedPair ? [dashedPair] : [])]
    .filter(match => consecutive(match[1], match[2]))
    .map(match => ({ index: match.index ?? 0, digits: match[1], last: Number(match[2]), length: match[0].length }))
    .find(
      found =>
        !chosen ||
        (chosen.index >= found.index && chosen.index < found.index + found.length) ||
        !(chosen.dashed || chosen.leads),
    )
  if (pair)
    return {
      index: pair.index,
      digits: pair.digits,
      last: pair.last,
      separated: DASH_BEFORE.test(untagged.slice(0, pair.index)),
    }
  const bracketed = (from: number) => {
    const bracket = tagged.slice(from).match(BRACKETED_EPISODE)
    if (!bracket || isYear(bracket[1])) return null
    const through = bracket[2] && consecutive(bracket[1], bracket[2]) ? { last: Number(bracket[2]) } : {}
    return { index: from + bracket.index!, digits: bracket[1], ...through }
  }
  if (chosen) {
    // "WHITE ALBUM 2 [05]": the loose number is the title's.
    const next = chosen.dashed || chosen.leads ? null : bracketed(chosen.index)
    const directly = next && !/[[(]/.test(tagged.slice(chosen.index, next.index))
    return directly && TWO_DIGITS.test(next.digits) && !PICTURE_HEIGHT.test(next.digits)
      ? next
      : { ...chosen, separated: chosen.dashed }
  }
  return bracketed(0) ?? (lettered[0] ? { ...lettered[0], separated: lettered[0].dashed } : null)
}

interface LocatedEpisode {
  episode: ParsedEpisode
  filename: string
  index: number
  length: number
  separated?: boolean
  bonus?: boolean
}

function locateEpisode(name: string): LocatedEpisode | null {
  const filename = name.split(PATH_SEPARATOR).pop() || ''
  if (!VIDEO_FILE.test(filename) || CREDITLESS.test(filename)) return null
  const standard = filename.match(SEASON_EPISODE)
  if (standard) {
    const rest = filename.slice(standard.index! + standard[0].length)
    const { last, length } = furtherEpisodes(rest, Number(standard[1]), Number(standard[2]))
    const piece = pieceAfter(rest)
    return {
      episode: {
        season: Number(standard[1]),
        episode: Number(standard[2]),
        explicit: true,
        ...(last > Number(standard[2]) ? { last } : piece),
      },
      filename,
      index: standard.index!,
      length: standard[0].length + length,
    }
  }
  const stem = filename.replace(VIDEO_FILE, '')
  const untagged = blank(stem, BRACKETED)
  const crossed = untagged.match(CROSSED_EPISODE) || untagged.match(LABEL_WITHOUT_S) || untagged.match(LABEL_WITHOUT_E)
  if (crossed)
    return {
      episode: {
        season: Number(crossed[1]),
        episode: Number(crossed[2]),
        explicit: true,
        ...pieceAfter(stem.slice(crossed.index! + crossed[0].length)),
      },
      filename,
      index: crossed.index!,
      length: crossed[0].length,
    }
  const named = filename.match(WORDED_EPISODE) || untagged.match(BARE_EPISODE)
  const apart = setApart(untagged)
  // "Show - 290 - Power - Episode 1" is episode 290.
  if (named && !(apart && apart.index! < named.index!)) {
    if (BONUS_AFTER_NUMBER.test(filename.slice(named.index! + named[0].length))) return null
    return {
      episode: {
        season: null,
        episode: Number(named[1]),
        explicit: true,
        ...pieceAfter(stem.slice(named.index! + named[0].length)),
      },
      filename,
      index: named.index!,
      length: named[0].length,
      bonus: BONUS_BEFORE_NUMBER.test(filename.slice(0, named.index)),
    }
  }
  // Unlabelled absolute episode numbers are common in whole-season encodes.
  // Only use these when no explicitly numbered episodes exist in the torrent.
  const unlabelled = locateUnlabelled(stem)
  if (!unlabelled || BONUS_AFTER_NUMBER.test(filename.slice(unlabelled.index + unlabelled.digits.length))) return null
  const tag = untagged.slice(0, unlabelled.index).match(SEASON_TAG)
  return {
    episode: {
      season: tag ? Number(tag[1]) : null,
      episode: Number(unlabelled.digits),
      explicit: false,
      ...(unlabelled.last
        ? { last: unlabelled.last }
        : pieceAfter(stem.slice(unlabelled.index + unlabelled.digits.length))),
    },
    filename,
    index: tag ? tag.index! : unlabelled.index,
    length: unlabelled.digits.length,
    separated: unlabelled.separated,
    bonus: BONUS_BEFORE_NUMBER.test(filename.slice(0, unlabelled.index)),
  }
}

export const FILE_NAME_MEMO_LIMIT = 80_000

interface FileNameReading {
  episode: Readonly<ParsedEpisode> | null
  title: string | null
  separated: boolean
  absolute?: number
  bonus?: NumberedBonus
}

/** An episode only of a series whose own title ends in the word for bonus material, as "Super Extra - 01" does. */
export interface NumberedBonus {
  episode: Readonly<ParsedEpisode>
  title: string
}

const readFileName = boundedMemo(FILE_NAME_MEMO_LIMIT, (name: string): FileNameReading => {
  const located = locateEpisode(name)
  if (!located) return { episode: null, title: null, separated: false }
  const title = located.filename
    .slice(0, located.index)
    .replace(LEADING_TAGS, '')
    .replace(TRAILING_VERSION, '')
    .replace(TRAILING_SEPARATORS, '')
    .trim()
  if (located.bonus)
    return { episode: null, title: null, separated: false, bonus: { episode: Object.freeze(located.episode), title } }
  const { season, explicit } = located.episode
  const beside =
    explicit && season ? located.filename.slice(located.index + located.length).match(ABSOLUTE_BESIDE)?.[1] : undefined
  return {
    episode: Object.freeze(located.episode),
    title,
    separated: !title || !!located.separated,
    ...(beside && !isYear(beside) ? { absolute: Number(beside) } : {}),
  }
})

export function episodeFromFilename(name: string): Readonly<ParsedEpisode> | null {
  return readFileName(name).episode
}

export function numberedBonus(name: string): NumberedBonus | null {
  return readFileName(name).bonus ?? null
}

export function episodeTitle(name: string): string | null {
  return readFileName(name).title
}

export const letteredPiece = (piece: string | undefined): piece is string => piece !== undefined && /[a-z]/.test(piece)

export function separatesEpisode(name: string): boolean {
  return readFileName(name).separated
}

export const episodeNumbers = ({ episode, last = episode }: Readonly<ParsedEpisode>): number[] =>
  Array.from({ length: Math.max(1, last - episode + 1) }, (_, index) => episode + index)

interface NamedEpisode {
  name: string
  episode: Readonly<ParsedEpisode>
}

const NAMINGS = ['labelled', 'named', 'numbered'] as const

const naming = ({ episode }: NamedEpisode): (typeof NAMINGS)[number] =>
  !episode.explicit ? 'numbered' : episode.season === null ? 'named' : 'labelled'

/** The absolute numbers of a release of one series that goes on from them to labels giving them too, "S07E12 (0207)". */
function absoluteNumbers(files: NamedEpisode[]): Set<number> | null {
  const ways = new Set(files.map(naming))
  if (ways.size !== 2 || ways.has('named') || new Set(files.map(({ name }) => episodeTitle(name))).size > 1) return null
  const seasonOffset = new Map<number | null, number>([[1, 0]])
  const numbers: number[] = []
  for (const { name, episode } of files) {
    if (!episode.explicit && episode.season === null && Number.isInteger(episode.episode)) {
      numbers.push(...episodeNumbers(episode))
      continue
    }
    const { absolute } = readFileName(name)
    if (!absolute || episode.last) return null
    const offset = absolute - episode.episode
    if (getOrCreate(seasonOffset, episode.season, () => offset) !== offset) return null
    numbers.push(absolute)
  }
  const distinct = new Set(numbers)
  return distinct.size === numbers.length ? distinct : null
}

/** "Gundam 00 - 01" is episode 1 where other files are of a series "Gundam 00", though "109 - 110" is two episodes. */
function withoutTitleNumbers(files: NamedEpisode[]): NamedEpisode[] {
  const pairs = files.filter(({ episode }) => !episode.explicit && episode.last)
  if (!pairs.length || pairs.length === files.length) return files
  const titles = new Set(files.map(({ name }) => episodeTitle(name) ?? ''))
  const inTitle = ({ name, episode }: NamedEpisode) => {
    const title = episodeTitle(name) ?? ''
    return [...titles].some(other => {
      const number = other.startsWith(title) ? other.slice(title.length).trim() : ''
      return /^\d+$/.test(number) && Number(number) === episode.episode
    })
  }
  return files.map(file => {
    if (!pairs.includes(file) || !inTitle(file)) return file
    const { last, ...episode } = file.episode
    return { ...file, episode: { ...episode, episode: last! } }
  })
}

/** The episode each file counts as: null for one named another way than most, unless it fills a gap they leave. */
export function commonlyNamed(named: NamedEpisode[]): (Readonly<ParsedEpisode> | null)[] {
  const files = withoutTitleNumbers(named)
  const count = { labelled: 0, named: 0, numbered: 0 }
  for (const file of files) count[naming(file)]++
  const way = NAMINGS.reduce((most, next) => (count[next] > count[most] ? next : most))
  if (count[way] === files.length || absoluteNumbers(files)) return files.map(({ episode }) => episode)
  const common = files.filter(file => naming(file) === way)
  const fillers = gapFillers(
    common,
    files.filter(file => naming(file) !== way),
  )
  const { season } = common[0].episode
  return files.map(file =>
    naming(file) === way ? file.episode : fillers.has(file.name) ? { ...file.episode, season } : null,
  )
}

function gapFillers(common: NamedEpisode[], others: NamedEpisode[]): Set<string> {
  const seasons = new Set(common.map(({ episode }) => episode.season))
  if (seasons.size !== 1) return new Set()
  const [season] = seasons
  const held = new Set(common.flatMap(({ episode }) => episodeNumbers(episode)))
  const highest = Math.max(...held)
  const titles = new Set(common.map(({ name }) => episodeTitle(name)))
  const alike = others.filter(({ name }) => titles.has(episodeTitle(name)))
  const labels = new Set(alike.flatMap(({ episode }) => episode.season ?? []))
  const filesOf = new Map<number, number>()
  for (const { episode } of others) filesOf.set(episode.episode, (filesOf.get(episode.episode) || 0) + 1)
  return new Set(
    alike.flatMap(({ name, episode }) =>
      Number.isInteger(episode.episode) &&
      episode.episode >= 1 &&
      episode.episode < highest &&
      filesOf.get(episode.episode) === 1 &&
      !episodeNumbers(episode).some(number => held.has(number)) &&
      (episode.season === null || (season === null ? labels.size === 1 : episode.season === season))
        ? [name]
        : [],
    ),
  )
}

function leavesOutEpisodes(files: NamedEpisode[], counted: (Readonly<ParsedEpisode> | null)[]): boolean {
  const held = new Set(counted.flatMap(episode => (episode ? episodeNumbers(episode) : [])))
  const titles = new Set(files.flatMap(({ name }, index) => (counted[index] ? [episodeTitle(name)] : [])))
  return files.some(
    ({ name, episode: { episode } }, index) =>
      !counted[index] && Number.isInteger(episode) && !held.has(episode) && titles.has(episodeTitle(name)),
  )
}

export function episodeRangeLabel(names: string[]): string | null {
  const parsed = names
    .filter(name => VIDEO_FILE.test(name) && !CREDITLESS.test(name))
    .map(name => ({ name, episode: episodeFromFilename(name) }))
  const read = parsed.filter((item): item is NamedEpisode => item.episode !== null)
  if (!parsed.length || read.length < parsed.length) return null
  const regular = read.filter(({ episode }) => episode.season !== 0)
  const counted = regular.length ? regular : read
  const absolute = absoluteNumbers(counted)
  if (absolute)
    return episodeNumbersLabel(
      [...absolute].sort((left, right) => left - right),
      3,
    )
  const named = commonlyNamed(counted)
  const episodes = named.flatMap(episode =>
    episode ? episodeNumbers(episode).map(number => ({ season: episode.season, number })) : [],
  )
  if (leavesOutEpisodes(counted, named) || !episodes.length || episodes.some(({ number }) => !Number.isInteger(number)))
    return null
  const seasons = new Set(episodes.map(({ season }) => season).filter(season => season !== null))
  if (seasons.size > 1) return `${new Set(episodes.map(({ season, number }) => `${season}:${number}`)).size} episodes`
  const numbers = [...new Set(episodes.map(({ number }) => number))].sort((a, b) => a - b)
  return episodeNumbersLabel(numbers, 3)
}

export function sameEpisodes(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  if (left.size !== right.size) return false
  for (const episode of left) if (!right.has(episode)) return false
  return true
}

export function episodeNumbersLabel(numbers: readonly number[], limit = Infinity): string | null {
  if (!numbers.length) return null
  const ranges: string[] = []
  for (let index = 0; index < numbers.length;) {
    let end = index
    while (end + 1 < numbers.length && numbers[end + 1] === numbers[end] + 1) end++
    ranges.push(end > index ? `${numbers[index]}–${numbers[end]}` : String(numbers[index]))
    index = end + 1
  }
  if (ranges.length > limit) return null
  return `${numbers.length === 1 ? 'Ep' : 'Eps'} ${ranges.join(', ')}`
}

interface Listing {
  releaseGroup: string
  info_hashes: string[]
  source_files?: ListedFile[]
  torrent_files?: { files: ListedFile[] }[]
  selected_files?: string[]
}

function videoSizes(listing: Listing): number[] {
  const listed = listing.source_files?.length
    ? listing.source_files
    : (listing.torrent_files || []).flatMap(torrent => torrent.files)
  const selected = new Set(listing.selected_files || [])
  const scoped = selected.size ? listed.filter(file => selected.has(file.name)) : []
  const files = scoped.length ? scoped : listed
  return files
    .filter(file => VIDEO_FILE.test(file.name) && Number.isSafeInteger(file.length) && file.length > 0)
    .map(file => file.length)
}

function containsAll(outer: number[], inner: number[]): boolean {
  const remaining = new Map<number, number>()
  for (const size of outer) remaining.set(size, (remaining.get(size) || 0) + 1)
  return inner.every(size => {
    const count = remaining.get(size) || 0
    remaining.set(size, count - 1)
    return count > 0
  })
}

/**
 * A group often has several listed releases, so its name alone never decides: one listing's video files must all
 * appear, byte for byte, in the other. `lenient` lets the name decide only for a listing without a torrent.
 */
export function releaseComparison(): (left: Listing, right: Listing, lenient?: boolean) => boolean {
  const readings = new Map<Listing, ListingReading>()
  const read = (listing: Listing): ListingReading => getOrCreate(readings, listing, () => listingReading(listing))
  return (left, right, lenient = false) => sameReading(read(left), read(right), lenient)
}

interface ListingReading {
  releaseGroup: string
  torrents: () => Set<string>
  sizes: () => number[]
}

function listingReading(listing: Listing): ListingReading {
  let torrents: Set<string> | undefined
  let sizes: number[] | undefined
  return {
    releaseGroup: listing.releaseGroup,
    torrents: () =>
      (torrents ??= new Set(
        listing.info_hashes.map(hash => hash.toLowerCase()).filter(hash => INFO_HASH_PATTERN.test(hash)),
      )),
    sizes: () => (sizes ??= videoSizes(listing)),
  }
}

function sameReading(left: ListingReading, right: ListingReading, lenient: boolean): boolean {
  if (!sameGroup(left.releaseGroup, right.releaseGroup)) return false
  const leftTorrents = left.torrents()
  const rightTorrents = right.torrents()
  for (const hash of rightTorrents) if (leftTorrents.has(hash)) return true
  const leftFiles = left.sizes()
  const rightFiles = right.sizes()
  if (leftFiles.length && rightFiles.length) {
    return leftFiles.length <= rightFiles.length
      ? containsAll(rightFiles, leftFiles)
      : containsAll(leftFiles, rightFiles)
  }
  return lenient && (!leftTorrents.size || !rightTorrents.size)
}
