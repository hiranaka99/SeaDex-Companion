import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test } from 'node:test'

const run = promisify(execFile)

async function replayCommand(...options: string[]): Promise<string> {
  const { stdout } = await run(process.execPath, ['scripts/replay-seadex.mjs', ...options], { windowsHide: true })
  return stdout
}

test("the command-line replay says when it assumed the Sonarr seasons from AniList's", async () => {
  const output = await replayCommand(
    ...['--from', 'tests/fixtures/seadex/valvrave.json', '--alid', '18295', '--episodes', '12', '--season', '2'],
    ...['--other', '1:16668=12'],
  )
  assert.match(output, /^Sonarr seasons assumed from AniList: 1 of 12 episodes, 2 of 12 episodes/m)
})

test('the command-line replay takes the Sonarr seasons as episode counts or a saved Sonarr episode list', async () => {
  const counted = await replayCommand(
    ...['--from', 'tests/fixtures/seadex/valvrave.json', '--alid', '18295', '--episodes', '12', '--season', '2'],
    ...['--other', '1:16668=12', '--sonarr', '12,12'],
  )
  assert.doesNotMatch(counted, /assumed/)
  assert.match(counted, /FFF \(Nyaa\) · Eps 13–24/)
  const babylonia = ['--from', 'tests/fixtures/seadex/fate-grand-order-babylonia.json', '--alid', '103275']
  const saved = await replayCommand(
    ...[...babylonia, '--episodes', '22'],
    ...['--sonarr-episodes', 'tests/fixtures/sonarr/fate-grand-order-babylonia-episodes.json'],
  )
  assert.doesNotMatch(saved, /assumed/)
  assert.match(saved, /hchcsen \(Nyaa\) · whole torrent/)
  const countedBabylonia = await replayCommand(...[...babylonia, '--episodes', '22', '--sonarr', '21'])
  assert.match(countedBabylonia, /hchcsen \(Nyaa\) · Eps 1–21 · 21 files/)
})

test("the command-line replay takes a Radarr movie by its AniList ID and titles and prints the movie's file", async () => {
  const movie = [
    ...['--from', 'tests/fixtures/seadex/movies.json', '--movie', 'Broken Blade 3', '--alid', '9252'],
    ...['--title', 'Break Blade 3: Kyoujin no Ato'],
  ]
  const listed = await replayCommand(...movie, '--files')
  assert.match(listed, /^Movie: Upgrade available · best Lulu$/m)
  assert.match(listed, /Lulu \(Nyaa\) · "\[Lulu\] Break Blade - 03 /)
  assert.match(listed, /^ +\+ \[Lulu\] Break Blade - 03 /m)
  assert.match(listed, /^ +- \[Lulu\] Break Blade - 01 /m)
  const held = await replayCommand(
    ...movie,
    '--own-file',
    '[Lulu] Break Blade - 03 [BD 1080p Hi10 FLAC][Dual-Audio].mkv',
  )
  assert.match(held, /^Movie: Best owned · best Lulu$/m)
})
