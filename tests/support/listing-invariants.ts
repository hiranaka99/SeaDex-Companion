import type { Release, ResultItem } from '../../shared/contracts.js'
import { normalizeTorrentPath, releaseForbidden } from '../../shared/download-plan.js'
import { normalizeInfoHash } from '../../shared/ids.js'
import { VIDEO_FILE, episodeFromFilename, releaseComparison, sameEpisodes } from '../../shared/releases.js'

const label = (release: Release) => `${release.releaseGroup} (${release.tracker})`
const partOf = (release: Release) => release.part || 'the season'

function torrentsOf(release: Release, file: string): string[] {
  const holding = (release.torrent_files || [])
    .filter(torrent => torrent.files.some(listed => normalizeTorrentPath(listed.name) === file))
    .flatMap(torrent => normalizeInfoHash(torrent.hash) ?? [])
  if (holding.length) return holding
  const hashes = release.info_hashes.flatMap(hash => normalizeInfoHash(hash) ?? [])
  return hashes.length ? hashes : (release.private_sources || []).map(source => source.id)
}

const listing = (release: Release) => ({
  releaseGroup: release.releaseGroup,
  info_hashes: release.info_hashes,
  torrent_files: release.torrent_files,
  selected_files: release.selected_files,
  source_files: release.private_sources?.flatMap(source => source.files),
})

function selectedFilesOf(release: Release): string[] {
  if (release.selected_files?.length) return release.selected_files
  const listed = [
    ...(release.torrent_files || []).flatMap(torrent => torrent.files),
    ...(release.private_sources || []).flatMap(source => source.files),
  ]
  return listed.filter(file => VIDEO_FILE.test(file.name)).map(file => file.name)
}

function filesByEpisode(files: string[]): Map<string, string[]> {
  const parsed = files.flatMap(file => {
    const episode = episodeFromFilename(file)
    return episode ? [{ file, episode }] : []
  })
  const explicit = parsed.some(({ episode }) => episode.explicit)
  const byEpisode = new Map<string, string[]>()
  for (const { file, episode } of parsed) {
    if (explicit && !episode.explicit) continue
    const key = episode.season === null ? String(episode.episode) : `S${episode.season}E${episode.episode}`
    byEpisode.set(key, [...(byEpisode.get(key) || []), file])
  }
  return byEpisode
}

/** The files of an episode split over several, "02 Part 1" and "02 Part 2", are taken together. */
function splitsEpisode(files: string[]): boolean {
  const pieces = files.map(file => episodeFromFilename(file)?.piece)
  return !pieces.includes(undefined) && new Set(pieces).size === files.length
}

export function listingViolations(result: ResultItem): string[] {
  const violations: string[] = []
  const selectedIn = new Map<string, string>()
  for (const release of result.releases) {
    if (releaseForbidden(release)) {
      const misfit = `although it does not fit the series' episode order`
      if (release.target) violations.push(`${label(release)} is the target of ${partOf(release)}, ${misfit}`)
      if (release.selected_files?.length) violations.push(`${label(release)} selects files to download, ${misfit}`)
      continue
    }
    const listedSize = (release.torrent_files || [])
      .flatMap(torrent => torrent.files)
      .reduce((sum, file) => sum + file.length, 0)
    if (!release.selected_files?.length && !release.size && listedSize > 0)
      violations.push(`${label(release)} is listed in ${partOf(release)} at size 0 with no files selected`)
    for (const [episode, files] of filesByEpisode(release.selected_files || []))
      if (files.length > 1 && !splitsEpisode(files))
        violations.push(
          `${label(release)} selects ${files.length} files for episode ${episode} in ${partOf(release)}: ${files.map(file => `"${file}"`).join(', ')}`,
        )
    for (const file of new Set(selectedFilesOf(release))) {
      const path = normalizeTorrentPath(file)
      const earlier = new Set<string>()
      for (const torrent of torrentsOf(release, path)) {
        const key = `${torrent}\0${path}`
        const part = selectedIn.get(key)
        if (part === undefined) selectedIn.set(key, partOf(release))
        else if (part !== partOf(release)) earlier.add(part)
      }
      for (const part of earlier)
        violations.push(`${label(release)} selects "${file}" in both ${part} and ${partOf(release)}`)
    }
  }
  result.releases.forEach((release, index) => {
    for (const other of result.releases.slice(index + 1)) {
      if (
        release.episode_selection &&
        other.episode_selection &&
        !sameEpisodes(new Set(release.episode_selection.covered), new Set(other.episode_selection.covered))
      )
        continue
      if (partOf(other) === partOf(release) && releaseComparison()(listing(release), listing(other)))
        violations.push(`${partOf(release)} lists ${label(release)} and ${label(other)}, which are the same release`)
    }
  })
  return violations
}
