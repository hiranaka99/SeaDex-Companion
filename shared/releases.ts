import { boundedMemo } from './bounded-memo.js'
import { INFO_HASH_PATTERN } from './ids.js'
import { sameGroup } from './season-parts.js'
import { getOrCreate } from './maps.js'

/** Identity includes file scope so a refreshed recommendation cannot silently change a selection. */
export function releaseIdentity(release: {
  part?: string
  releaseGroup?: string
  tracker?: string
  info_hashes?: string[]
  selected_files?: string[]
}): string {
  return JSON.stringify([
    release.part || '',
    release.releaseGroup || '',
    release.tracker || '',
    [...(release.info_hashes || [])].map(hash => hash.toLowerCase()).sort(),
    [...(release.selected_files || [])].sort(),
  ])
}

/** A bundled special as release details name it: Sonarr's special and its title, "S00E01 Eris the Goblin Slayer". */
export function bundledSpecialLabel(special: { episode: number; title?: string }): string {
  const number = `S00E${String(special.episode).padStart(2, '0')}`
  return special.title ? `${number} ${special.title}` : number
}

export const VIDEO_FILE = /\.(?:mkv|mp4|avi|m4v|ts|webm)$/i

/**
 * A creditless opening or ending, or the creditless cut of an episode, which is bonus material and never an episode:
 * "NCOP" or "NCED" ("NCED01", "NCOPv2"), "NC" on its own ("NC ED 2", "12 (NC)", "NC Ver.", "NC-Prologue"),
 * "Creditless", "Textless", or a "Clean OP". The letters are no part of a longer word, so "Sentenced to Be a Hero"
 * names none, and neither does the group tag "[NC-Raws]".
 */
export const CREDITLESS =
  /(?<![A-Za-z])NC(?:OP|ED)|(?<![A-Za-z[])NC(?![A-Za-z-])|(?<![A-Za-z[])NC[ ._-](?:OP|ED|Avant|Prologue|Epilogue)(?![A-Za-z])|(?<![A-Za-z])(?:Creditless|Textless|Non[ ._-]?Credit)(?![a-z])|(?<![A-Za-z])Clean[ ._-]?(?:OP|ED|Opening|Ending)(?![A-Za-z])/i

export interface ParsedEpisode {
  episode: number
  /**
   * The season the name gives: of a label ("S02E05", "2x05"), or of a group's own season tag ahead of an unlabelled
   * number ("Show S2 - 05"); null when the name gives none.
   */
  season: number | null
  /** Whether the name labels the episode in so many words: "S02E05", "2x05", "Episode 5", "E05". */
  explicit: boolean
  /** The last episode of a file that holds several ("S01E14-E15", "10+11"); absent for a file of one episode. */
  last?: number
}

/** An audio codec followed by its channel layout, such as "E-AC3 5.1", "DDP7.1" or "FLAC 2.0". */
const AUDIO_CHANNELS =
  /\b(?:E-?AC-?3|AC-?3|DDP?\+?|DD\+|AAC(?:-LC)?|FLAC|Opus|DTS(?:-HD)?(?:[ .-]?(?:MA|HRA|X))?|TrueHD|Atmos|L?PCM|MP3|Vorbis)[ ._-]?\d\.\d\b/gi

/**
 * A season named in words, such as "Season 3". After an ordinal the season is already named, so the number that
 * follows is the episode: "2nd Season 25" and "Second Season - 01" name episodes 25 and 1.
 */
const SEASON_NUMBER =
  /(?<!(?:\d(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|final)[ ._])\bSeason[ ._]?\d{1,2}\b/gi

/**
 * Numbers that describe the encode and stand outside brackets in dot-separated names: a channel layout on its own
 * ("5.1"), a video codec ("H.264", "x 265"), a bit depth ("10-bit") and a frame rate ("23.976").
 */
const ENCODE_NUMBERS = /(?<![\d.v])[1-9]\.[01](?![\d])|\b[hx][ .]?26[45]\b|\b\d{1,2}[ -]?bits?\b|\b\d{2}\.\d{2,3}\b/gi

/** Tags in square brackets or parentheses: the group, the encode, the checksum, the year. */
const BRACKETED = /\[[^\]]*\]|\([^)]*\)/g

/**
 * A number standing on its own in a name written with spaces, with the version suffix of a re-release ("01v2",
 * "01 v2", "02v2.1"). A fractional episode has one decimal digit ("13.5"); a number never matches as just the whole
 * part or the decimals of any other decimal, so "5.1" and "Evangelion 1.11" give no episode.
 */
const SPACED_NUMBER = /(?<![^\s_-])(\d{1,4}(?:\.\d(?!\d))?)(?!\.?\d)(?:[ _]?v\d{1,2}(?:\.\d)?)?(?![^\s._-])/g

/**
 * A number standing on its own in a name written without spaces, where dots and underscores separate the words:
 * "Naruto.001.v4.480p", "Show.05.1080p", "[Group]_Show_01_(1080p)".
 */
const DOTTED_NUMBER = /(?<![^\s._-])(\d{1,4})(?!\d)(?:[._]?v\d{1,2})?(?![^\s._-])/g

/**
 * A word for bonus material, when the number follows it directly: "ED - 4", "Menu 01", "PV 1", "Vol. 1",
 * "Audio Dramas - 07". The number counts the bonus items, not the episodes.
 */
const BONUS_BEFORE_NUMBER =
  /(?<![A-Za-z])(?:OP|ED|Opening|Ending|PV|CM|(?:BD|DVD)?[ ._-]?Menu|Vol(?:ume)?\.?|Preview|Trailer|Promo|Teaser|Spot|Logo|MV|Interview|Omake|Extras?|Bonus|Dramas?|Disc)[\s._#-]*$/i

/** A word for bonus material directly after an episode's number: "Episode 01 Preview", "EP26 Picture Drama". */
const BONUS_AFTER_NUMBER = /^[\s._-]*(?:Preview|Trailer|(?:Picture|Audio)[\s._-]?Drama|Commentary)(?![A-Za-z])/i

/** A group's own season tag directly ahead of the episode number: the "S2 - " of "Show S2 - 05". */
const SEASON_TAG = /(?<![A-Za-z0-9])S(\d{1,2})[\s_]+-[\s_]*$/

/**
 * Two episodes in one file, joined without spaces ("10+11", "045&046", "001-002"), or by a dash where the name ends
 * ("109 - 110"). They are consecutive numbers of the same width, so a number in an episode's title ("36 - 1.28",
 * "09 - 10 Years Later") is none.
 */
const JOINED_EPISODES = /(?<![^\s_-])(\d{2,4})(?:v\d{1,2})?[+&-](\d{2,4})(?:v\d{1,2})?(?![^\s._-])/g
const DASHED_EPISODES = /(?<![^\s_-])(\d{2,4})[\s_]+-[\s_]+(\d{2,4})[\s_]*$/

/** A separating dash where the text ends: what stands before a number after it. */
const DASH_BEFORE = /[\s_]-[\s_]*$/
/** A separating dash where the text starts: what follows a number that leads the name. */
const DASH_AFTER = /^[\s_]*-[\s_]/
const TWO_DIGITS = /^\d{2,}/
/** An episode in a bracket of its own, "[01]" or "[109-110]", for a name with no number outside brackets. */
const BRACKETED_EPISODE = /\[(\d{1,4})(?:v\d{1,2})?(?:-(\d{1,4}))?[\](]/

/** The separator of a path's folders. */
export const PATH_SEPARATOR = /[\\/]/

/**
 * A season and episode label, "S01E05", "S05.E01" or "S01EP01". A fractional episode is a single decimal digit
 * followed by a delimiter or version tag, so dot-separated scene tags like "S01E01.1080p" or "S01E13.100-yen" stay
 * whole episode numbers. Where a dot, dash or underscore follows the digit, the name goes on with the episode's title,
 * which can start with a digit of its own ("S01E07.2.Scott.2.Pilgrim", "S01EP13.3-D Ant"): only a half episode is read
 * there.
 */
const SEASON_EPISODE =
  /S(\d{1,3})[._]?EP?(\d{1,3}(?:\.5(?=(?:v\d{1,2})?(?:[ ._[\]()-]|E\d|$))|\.\d(?=(?:v\d{1,2})?(?:[ [\]()]|$)))?)/i
/** The further episodes directly after a label, as "S01E14-E15" and "S01E01E02" name them. */
const FURTHER_EPISODES = /^(?:-?E\d{1,3})+(?!\d)/i
const TRAILING_NUMBER = /(\d+)$/
/**
 * "1x12" and "01x01" name the season and the episode. A resolution such as "1920x1080" has more digits, and a group
 * named "[0x539]" sits in brackets.
 */
const CROSSED_EPISODE = /(?<![^\s._-])(\d{1,2})x(\d{2,3})(?![^\s._-])/
/**
 * "Episode 5" and "Ep05". An underscore is part of a word to `\b`, so "_Ep10_" is told from a word ending in "ep" by
 * the letter before it.
 */
const WORDED_EPISODE = /(?<![A-Za-z])(?:[EÉ]pisode|Ep\.?)\s*[._-]*\s*(\d{1,3}(?:\.\d)?)(?:v\d{1,2})?(?=[ ._[\]()-]|$)/i
/** A bare "E05", read outside brackets. */
const BARE_EPISODE = /(?<![^\s._-])E(\d{2,3})(?:v\d{1,2})?(?![^\s._'-])/

/** The bracketed tags a name starts with, and the separators a series title ends with. */
const LEADING_TAGS = /^(?:\s*(?:\[[^\]]*\]|\([^)]*\)))+/
const TRAILING_SEPARATORS = /[\s._-]+$/

/** A year a name carries, which is no episode number: "Show.2017.1080p". Long-running series pass 1000 episodes. */
const isYear = (digits: string): boolean => digits.length === 4 && Number(digits) >= 1900 && Number(digits) <= 2099

const blank = (text: string, pattern: RegExp): string => text.replace(pattern, match => ' '.repeat(match.length))

/**
 * The unlabelled episode number of a name without its extension, and where it sits. A series title can carry
 * numbers of its own ("Mob Psycho 100 - 05", "91 Days - 04v2", "Kimi to Boku 2 01"), and so can an episode title
 * ("05 - The 7 Sins"). Among the lone numbers outside brackets the episode is, in this order: the number after a
 * separating dash that ends the name; the number the name starts with, when a dash follows it; the first number
 * after a separating dash; the last number of two digits or more; the last number. A name with no number outside
 * brackets may give it a bracket of its own: "[Show][01][BD]", "Show [109-110] [BD]". Two consecutive numbers joined
 * as one ("10+11", "001-002", "[109-110]") are the first and the last episode of a file that holds both.
 */
function locateUnlabelled(stem: string): { index: number; digits: string; last?: number } | null {
  // Each step blanks text to its own length, so a number keeps its place in the name.
  const tagged = blank(blank(blank(stem, AUDIO_CHANNELS), SEASON_NUMBER), ENCODE_NUMBERS)
  const untagged = blank(tagged, BRACKETED)
  const numbers = [...untagged.matchAll(/\s/.test(stem) ? SPACED_NUMBER : DOTTED_NUMBER)]
    .filter(match => !isYear(match[1]))
    .map(match => ({
      index: match.index,
      digits: match[1],
      dashed: DASH_BEFORE.test(untagged.slice(0, match.index)),
      leads: !untagged.slice(0, match.index).trim() && DASH_AFTER.test(untagged.slice(match.index + match[0].length)),
      ends: !untagged.slice(match.index + match[0].length).trim(),
    }))
  const lastFirst = [...numbers].reverse()
  const chosen =
    numbers.find(number => number.dashed && number.ends) ||
    numbers.find(number => number.leads) ||
    numbers.find(number => number.dashed) ||
    lastFirst.find(number => TWO_DIGITS.test(number.digits)) ||
    lastFirst[0]
  // Two consecutive numbers of one width hold two episodes, unless the name marks another number as its episode.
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
  if (pair) return { index: pair.index, digits: pair.digits, last: pair.last }
  if (chosen) return chosen
  const bracket = tagged.match(BRACKETED_EPISODE)
  if (!bracket || isYear(bracket[1])) return null
  const through = bracket[2] && consecutive(bracket[1], bracket[2]) ? { last: Number(bracket[2]) } : {}
  return { index: bracket.index!, digits: bracket[1], ...through }
}

/** A file's episode number, and where in the file's own name the number sits and how long it is. */
function locateEpisode(
  name: string,
): { episode: ParsedEpisode; filename: string; index: number; length: number } | null {
  const filename = name.split(PATH_SEPARATOR).pop() || ''
  if (!VIDEO_FILE.test(filename) || CREDITLESS.test(filename)) return null
  const standard = filename.match(SEASON_EPISODE)
  if (standard) {
    // "S01E14-E15" and "S01E01E02" hold every episode from the first to the last they name.
    const further = filename.slice(standard.index! + standard[0].length).match(FURTHER_EPISODES)
    const last = further ? Number(further[0].match(TRAILING_NUMBER)![1]) : 0
    return {
      episode: {
        season: Number(standard[1]),
        episode: Number(standard[2]),
        explicit: true,
        ...(last > Number(standard[2]) ? { last } : {}),
      },
      filename,
      index: standard.index!,
      length: standard[0].length + (further ? further[0].length : 0),
    }
  }
  const stem = filename.replace(VIDEO_FILE, '')
  // Blanked to its own length, so what is left keeps its place in the name.
  const untagged = blank(stem, BRACKETED)
  const crossed = untagged.match(CROSSED_EPISODE)
  if (crossed)
    return {
      episode: { season: Number(crossed[1]), episode: Number(crossed[2]), explicit: true },
      filename,
      index: crossed.index!,
      length: crossed[0].length,
    }
  // "Episode 5", "Ep05" and, outside brackets, a bare "E05".
  const named = filename.match(WORDED_EPISODE) || untagged.match(BARE_EPISODE)
  if (named) {
    if (namesBonus(filename, named.index!, named[0].length)) return null
    return {
      episode: { season: null, episode: Number(named[1]), explicit: true },
      filename,
      index: named.index!,
      length: named[0].length,
    }
  }
  // Unlabelled absolute episode numbers are common in whole-season encodes.
  // Only use these when no explicitly numbered episodes exist in the torrent.
  const unlabelled = locateUnlabelled(stem)
  if (!unlabelled || namesBonus(filename, unlabelled.index, unlabelled.digits.length)) return null
  // "Show S2 - 05": the group's own season tag, which the series title leaves out.
  const tag = untagged.slice(0, unlabelled.index).match(SEASON_TAG)
  return {
    episode: {
      season: tag ? Number(tag[1]) : null,
      episode: Number(unlabelled.digits),
      explicit: false,
      ...(unlabelled.last ? { last: unlabelled.last } : {}),
    },
    filename,
    index: tag ? tag.index! : unlabelled.index,
    length: unlabelled.digits.length,
  }
}

/** Whether the number at `index` of a name counts bonus material: a word for it stands directly before or after. */
function namesBonus(filename: string, index: number, length: number): boolean {
  return BONUS_BEFORE_NUMBER.test(filename.slice(0, index)) || BONUS_AFTER_NUMBER.test(filename.slice(index + length))
}

/**
 * How many file names keep their reading. A scan reads the same names many times over, from each pass of the episode
 * map and the season scope; the catalog's releases of a library's titles name well under this many files.
 */
export const FILE_NAME_MEMO_LIMIT = 25_000

/** A file name as it reads: its episode and the series title ahead of it, both null when it names no episode. */
interface FileNameReading {
  episode: Readonly<ParsedEpisode> | null
  title: string | null
}

/**
 * The reading of a file name, read once and remembered while it is among the `FILE_NAME_MEMO_LIMIT` names asked for
 * last. Every caller shares one reading of a name, so it is frozen.
 */
const readFileName = boundedMemo(FILE_NAME_MEMO_LIMIT, (name: string): FileNameReading => {
  const located = locateEpisode(name)
  if (!located) return { episode: null, title: null }
  return {
    episode: Object.freeze(located.episode),
    title: located.filename.slice(0, located.index).replace(LEADING_TAGS, '').replace(TRAILING_SEPARATORS, '').trim(),
  }
})

/** The episode a file names, read once while the name is remembered (`FILE_NAME_MEMO_LIMIT`); shared and frozen. */
export function episodeFromFilename(name: string): Readonly<ParsedEpisode> | null {
  return readFileName(name).episode
}

/**
 * The series title a file names ahead of its episode number, without leading bracketed tags:
 * "To LOVE-Ru Darkness" for "[Holomux] To LOVE-Ru Darkness 03 [BD 1080p][61C78D1D].mkv". Empty when nothing
 * precedes the number; null when the file names no episode.
 */
export function episodeTitle(name: string): string | null {
  return readFileName(name).title
}

/**
 * Episode ranges a file list covers, such as "Eps 13–24" or "Ep 5". Null unless every video file names its
 * episode, so a partial parse never understates what a download contains.
 */
export function episodeRangeLabel(names: string[]): string | null {
  // Creditless openings and endings are extras, not episodes.
  const parsed = names.filter(name => VIDEO_FILE.test(name) && !CREDITLESS.test(name)).map(episodeFromFilename)
  if (!parsed.length || parsed.some(episode => !episode)) return null
  // An `S00` special is not one of the regular episodes, nor a sign of how they are numbered.
  const regular = parsed.filter(episode => episode!.season !== 0)
  const counted = regular.length ? regular : parsed
  const explicit = counted.some(episode => episode!.explicit)
  const numbers = [
    ...new Set(
      counted
        .filter(episode => !explicit || episode!.explicit)
        .flatMap(episode =>
          Array.from(
            { length: Math.max(1, (episode!.last ?? episode!.episode) - episode!.episode + 1) },
            (_, index) => episode!.episode + index,
          ),
        ),
    ),
  ]
  if (!numbers.length || numbers.some(number => !Number.isInteger(number))) return null
  numbers.sort((a, b) => a - b)
  return episodeNumbersLabel(numbers, 3)
}

/** Two selections cover the same regular episodes, regardless of their file names or order. */
export function sameEpisodes(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  if (left.size !== right.size) return false
  for (const episode of left) if (!right.has(episode)) return false
  return true
}

/** A sorted list of Sonarr episode numbers, including gaps in a wanted download. */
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

type ListedFile = { name: string; length: number }
interface Listing {
  releaseGroup: string
  info_hashes?: string[]
  source_files?: ListedFile[]
  torrent_files?: { files: ListedFile[] }[]
  selected_files?: string[]
}

/**
 * The sizes of a listing's video files. Extras and subtitles never identify a release. A listing scoped to
 * some of its torrent's files, such as one season of a whole-series batch, is identified by those files alone.
 */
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

/** Whether every size in `inner` has its own byte-identical counterpart in `outer`. */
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
 * Whether two SeaDex listings are the same release, such as one encode uploaded to two trackers.
 * A group often has several listed releases (a BD and a WEB release, or two encodes of a movie),
 * so the group name alone never decides. Two listings are the same release when one's video files all appear,
 * byte for byte, in the other, which covers a copy that leaves out a bonus episode. Without file sizes, two
 * different torrents are two releases; `lenient` lets the group name decide only for a listing without a torrent, such as a private-tracker copy.
 */
export function sameRelease(left: Listing, right: Listing, lenient = false): boolean {
  return sameReading(listingReading(left), listingReading(right), lenient)
}

/**
 * `sameRelease` for comparing the same listings with one another many times, as a part's releases are: each listing's
 * torrents and video files are read once, when it is first compared. The listings must not change meanwhile.
 */
export function releaseComparison(): (left: Listing, right: Listing, lenient?: boolean) => boolean {
  const readings = new Map<Listing, ListingReading>()
  const read = (listing: Listing): ListingReading => getOrCreate(readings, listing, () => listingReading(listing))
  return (left, right, lenient = false) => sameReading(read(left), read(right), lenient)
}

/** What `sameRelease` compares of a listing, each read the first time it is asked for. */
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
        (listing.info_hashes || []).map(hash => hash.toLowerCase()).filter(hash => INFO_HASH_PATTERN.test(hash)),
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
  // One upload can add extras to the same encode, such as an OVA beside the season's episodes.
  if (leftFiles.length && rightFiles.length) {
    return leftFiles.length <= rightFiles.length
      ? containsAll(rightFiles, leftFiles)
      : containsAll(leftFiles, rightFiles)
  }
  return lenient && (!leftTorrents.size || !rightTorrents.size)
}
