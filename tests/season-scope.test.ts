// The season scope: which files of a listed release one season, part or split season takes, read under one set of
// rules wherever its episodes are counted, sized or downloaded.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listForSeason, seasonScope, type SeasonShape } from '../server/season-scope.js'
import type { ReleaseCandidate } from '../server/types.js'
import { partScope } from './support/season-scope.js'

const HASH = 'a'.repeat(40)
const candidate = (files: { name: string; length: number }[]): ReleaseCandidate => ({
  releaseGroup: 'Group',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: files.reduce((sum, file) => sum + file.length, 0),
  file_count: files.length,
  is_best: true,
  info_hashes: [HASH],
  source_files: files,
  torrent_files: [{ hash: HASH, files }],
})
const episode = (number: number, length = 100) => ({
  name: `Show/[Group] Show - ${String(number).padStart(2, '0')} [1080p].mkv`,
  length,
})

test('numbered files in an extras folder are never episodes, so the season takes only its own', () => {
  const episodes = Array.from({ length: 12 }, (_, index) => episode(index + 1))
  const release = candidate([
    ...episodes,
    { name: 'Show/Extras/Menu 01.mkv', length: 5 },
    { name: 'Show/Extras/Menu 02.mkv', length: 5 },
  ])
  const scoped = partScope(release, { episodes: 12 })
  assert.deepEqual(
    scoped.selected_files,
    episodes.map(file => file.name),
  )
  assert.equal(scoped.size, 1200)
  assert.equal(scoped.file_count, 12)
})

test('a release that does not fit the episode order takes no files of a split season', () => {
  // Labelled S01E01–S01E10 where Sonarr's split season 1 has two episodes.
  const files = Array.from({ length: 10 }, (_, index) => ({ name: `Show S01E0${index}.mkv`, length: 100 }))
  files[0] = { name: 'Show S01E10.mkv', length: 100 }
  const shape: SeasonShape = { season: 1, offset: 0, titles: [], take: { split: [1, 2] } }
  const listed = listForSeason(candidate(files), shape, { covered: 2, seasonEpisodes: 2, anilistEpisodes: 2 })
  assert.ok(listed)
  assert.deepEqual(listed.episode_misfit, { release_episodes: 10, series_episodes: 2 })
  assert.equal(seasonScope(listed, shape).selected_files, undefined)
  // Without the episode-order check, the split season takes its own two episodes.
  const fitting = listForSeason(candidate(files), shape)
  assert.deepEqual(seasonScope(fitting!, shape).selected_files, ['Show S01E01.mkv', 'Show S01E02.mkv'])
})

test('the size of one episode of a multi-series release counts only the files of the season’s own series', () => {
  const release = candidate([
    { name: '[Group] Show 01 [1080p].mkv', length: 100 },
    { name: '[Group] Show 02 [1080p].mkv', length: 100 },
    { name: '[Group] Show Darkness 01 [1080p].mkv', length: 1000 },
    { name: '[Group] Show Darkness 02 [1080p].mkv', length: 1000 },
  ])
  const shape: SeasonShape = {
    season: 1,
    offset: 0,
    titles: ['Show Darkness'],
    take: { parts: 1, episodes: 2, total: 2 },
  }
  assert.equal(listForSeason(release, shape)?.episode_bytes, 1000)
  assert.deepEqual(seasonScope(release, shape).selected_files, [
    '[Group] Show Darkness 01 [1080p].mkv',
    '[Group] Show Darkness 02 [1080p].mkv',
  ])
})

test('a split season whose episodes are not all in a release does not list it', () => {
  const release = candidate([episode(1), episode(2), episode(3)])
  const shape: SeasonShape = { season: 2, offset: 2, titles: [], take: { split: [1, 2] } }
  assert.equal(listForSeason(release, shape), null)
  const listed = listForSeason(release, { ...shape, offset: 1 })
  assert.deepEqual(listed?.selected_files, [episode(2).name, episode(3).name])
})

test('a season batch short of its last episodes gives its later part only the episodes it holds', () => {
  // Twenty of the season's 25 episodes, with no special to stand in for the missing ones.
  const release = candidate(Array.from({ length: 20 }, (_, index) => episode(index + 1)))
  const first = partScope(release, { episodes: 13, parts: 2, total: 25 })
  const second = partScope(release, { episodes: 12, part: 1, parts: 2, offset: 13, total: 25 })
  assert.deepEqual(
    first.selected_files,
    Array.from({ length: 13 }, (_, index) => episode(index + 1).name),
  )
  assert.deepEqual(
    second.selected_files,
    Array.from({ length: 7 }, (_, index) => episode(index + 14).name),
  )
  assert.equal(second.file_count, 7)
  assert.equal(second.size, 700)
})

test('a season batch that files episode 0 as a special starts each part one episode earlier', () => {
  // AniList counts episode 0 in the first part's 3 episodes; the batch numbers 1–4 and files episode 0 as `S00E01`,
  // beside a trailer whose episode cannot be read.
  const named = (label: string) => ({ name: `Show/[Group] Show - ${label} [1080p].mkv`, length: 100 })
  const release = candidate([
    named('S00E01'),
    ...[1, 2, 3, 4].map(number => named(`S01E0${number}`)),
    { name: 'Show/[Group] Show - Trailer [1080p].mkv', length: 100 },
  ])
  const first = partScope(release, { episodes: 3, parts: 2, total: 5 })
  const second = partScope(release, { episodes: 2, part: 1, parts: 2, offset: 3, total: 5 })
  assert.deepEqual(first.selected_files, [named('S01E01').name, named('S01E02').name])
  assert.deepEqual(second.selected_files, [named('S01E03').name, named('S01E04').name])
})
