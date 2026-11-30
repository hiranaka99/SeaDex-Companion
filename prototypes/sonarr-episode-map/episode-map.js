// PROTOTYPE, not production code. See README.md in this folder.
//
// Maps the files of one release onto Sonarr's own episodes. No AniList episode counts are read: the only thing the
// caller says about AniList is where the release's SeaDex entry starts in Sonarr (`anchor`).
//
// Pure: no I/O, no DOM. `parse` is the app's `episodeFromFilename`, passed in.

const VIDEO = /\.(?:mkv|mp4|avi|m4v|ts|webm)$/i
const EXTRAS_FOLDER = /^(?:extras?|specials?|bonus(?:es)?|nc(?:op|ed)?s?|menus?)$/i
const inExtrasFolder = name =>
  name
    .split(/[\\/]/)
    .slice(0, -1)
    .some(folder => EXTRAS_FOLDER.test(folder.trim()))

const key = (season, episode) => `${season}:${episode}`
export const episodeTag = episode =>
  episode ? `S${String(episode.season).padStart(2, '0')}E${String(episode.episode).padStart(2, '0')}` : ''

/**
 * Sonarr's episodes of one series, ready for lookups: the regular episodes in order, by `season:episode` and by
 * absolute number. A series without absolute numbers counts its regular episodes in order instead.
 */
export function episodeIndex(episodes) {
  const regular = episodes
    .filter(episode => episode.season > 0 && episode.episode > 0)
    .sort((left, right) => left.season - right.season || left.episode - right.episode)
  const position = new Map(regular.map((episode, index) => [key(episode.season, episode.episode), index]))
  const numbered = regular.filter(episode => episode.absolute)
  const absolute =
    numbered.length === regular.length
      ? new Map(numbered.map(episode => [episode.absolute, episode]))
      : new Map(regular.map((episode, index) => [index + 1, episode]))
  const specials = new Map(episodes.filter(episode => episode.season === 0).map(episode => [episode.episode, episode]))
  return { regular, position, absolute, specials, countsInOrder: numbered.length !== regular.length }
}

/** How each file of a release is read before any mapping: an episode, a special, an extra, or unread. */
function readFiles(files, parse) {
  const read = files
    .filter(file => VIDEO.test(file.name))
    .map(file => {
      if (inExtrasFolder(file.name)) return { name: file.name, kind: 'extra' }
      const parsed = parse(file.name)
      if (!parsed) return { name: file.name, kind: /(?<![A-Za-z])NC(?:OP|ED)/i.test(file.name) ? 'extra' : 'unread' }
      const labelled = parsed.explicit && parsed.season !== null
      const text = labelled
        ? `S${String(parsed.season).padStart(2, '0')}E${String(parsed.episode).padStart(2, '0')}`
        : String(parsed.episode)
      if (!Number.isInteger(parsed.episode) || (labelled && parsed.season === 0))
        return { name: file.name, kind: 'special', text }
      return { name: file.name, kind: 'episode', text, labelled, season: parsed.season, number: parsed.episode }
    })
  // Explicitly labelled episodes win over unlabelled numbers, as in the app.
  const anyLabelled = read.some(file => file.kind === 'episode' && file.labelled)
  return read.map(file =>
    file.kind === 'episode' && anyLabelled && !file.labelled ? { ...file, kind: 'special' } : file,
  )
}

/**
 * The ways a release can number its episodes, each as a function from one read file to a Sonarr episode.
 * - `sonarr`: as Sonarr numbers them. A label `S02E05` is that episode, and a number past its season's end runs on
 *   into the next season; an unlabelled number is the absolute number.
 * - `season`: counted from the first episode of the entry's Sonarr season ("Show S2 - 01").
 * - `part`: counted from the first episode of the entry itself, a later cour ("Show Part 2 - 01").
 */
function schemes(index, anchor, primarySeason) {
  const at = position => (position >= 0 ? index.regular[position] || null : null)
  const from = start => file =>
    file.number >= 1 && (!file.labelled || file.season === primarySeason) ? at(start + file.number - 1) : null
  const list = [
    {
      name: 'sonarr',
      map: file => {
        if (!file.labelled) return index.absolute.get(file.number) || null
        const start = index.position.get(key(file.season, 1))
        return start === undefined || file.number < 1 ? null : at(start + file.number - 1)
      },
    },
  ]
  const seasonStart = index.position.get(key(anchor.season, 1))
  const entryStart = anchor.entryStart ?? seasonStart
  const partStart = index.position.get(key(anchor.season, anchor.episodes[0]))
  if (entryStart !== undefined) list.push({ name: 'season', map: from(entryStart) })
  if (partStart !== undefined && partStart !== entryStart) list.push({ name: 'part', map: from(partStart) })
  return list
}

/**
 * Maps a release's files onto Sonarr's episodes and says which of them the entry's own episodes take.
 *
 * `anchor` is all that is said about the SeaDex entry: `season` and `episodes`, the Sonarr episodes it stands for
 * (a season, one cour of it, or a split season), and `entryStart`, the position of the entry's first episode when
 * it starts in an earlier season.
 *
 * The numbering is the one under which the files cover most of the entry's episodes; then the one that places most
 * files; then Sonarr's own. `ambiguous` says another numbering covers as much with other files.
 */
export function mapRelease(files, index, anchor, parse) {
  const read = readFiles(files, parse)
  const episodes = read.filter(file => file.kind === 'episode')
  const target = new Set(anchor.episodes.map(episode => key(anchor.season, episode)))
  const seasons = new Map()
  for (const file of episodes) if (file.labelled) seasons.set(file.season, (seasons.get(file.season) || 0) + 1)
  const primarySeason = seasons.has(anchor.season)
    ? anchor.season
    : ([...seasons].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null)

  const tried = schemes(index, anchor, primarySeason).map(scheme => {
    const placed = episodes.map(file => ({ file, to: scheme.map(file) }))
    const inTarget = placed.filter(({ to }) => to && target.has(key(to.season, to.episode)))
    const distinct = list => new Set(list.map(({ to }) => key(to.season, to.episode))).size
    return {
      name: scheme.name,
      placed,
      selected: inTarget.map(({ file }) => file.name),
      // Most of the entry's episodes covered, then most files placed, then most of them in the entry's own season:
      // a batch of the whole season counts from the season's start, not from its second cour.
      score: [
        distinct(inTarget),
        distinct(placed.filter(({ to }) => to)),
        distinct(placed.filter(({ to }) => to && to.season === anchor.season)),
      ],
    }
  })
  const compare = (left, right) => left.score.map((value, at) => value - right.score[at]).find(Boolean) || 0
  const best = tried.reduce((chosen, scheme) => (compare(scheme, chosen) > 0 ? scheme : chosen))
  const same = (left, right) => left.length === right.length && left.every(name => right.includes(name))
  const ambiguous =
    best.score[0] > 0 &&
    tried.some(scheme => scheme !== best && compare(scheme, best) === 0 && !same(scheme.selected, best.selected))
  const unread = read.filter(file => file.kind === 'unread').length

  const byEpisode = new Map()
  for (const { file, to } of best.placed)
    if (to) byEpisode.set(key(to.season, to.episode), [...(byEpisode.get(key(to.season, to.episode)) || []), file.name])
  const placedTo = new Map(best.placed.map(({ file, to }) => [file.name, to]))
  return {
    scheme: best.name,
    ambiguous,
    target: target.size,
    covered: best.score[0],
    selected: best.selected,
    // Nothing lands and some names cannot be read: the release is taken whole, as the app does today.
    whole: best.score[0] === 0 && unread > 0,
    // Files labelled with a season Sonarr has, numbered past the end of the series: another episode order.
    beyond: best.placed.filter(({ file, to }) => file.labelled && !to && index.position.has(key(file.season, 1)))
      .length,
    // Episodes that two or more files claim: extras numbered like episodes, or another series of the same torrent.
    collisions: [...byEpisode].filter(([, names]) => names.length > 1).map(([episode, names]) => ({ episode, names })),
    files: read.map(file => {
      const to = placedTo.get(file.name) || null
      return {
        name: file.name,
        kind: file.kind,
        read: file.text || '',
        to: to ? { season: to.season, episode: to.episode } : null,
        // A label Sonarr has no episode for: Sonarr itself would not import the file by its name.
        exact: !file.labelled || !to ? null : to.season === file.season && to.episode === file.number,
        taken: Boolean(to && target.has(key(to.season, to.episode))),
      }
    }),
  }
}
