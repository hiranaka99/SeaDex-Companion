// How file names read, over one real name of each way SeaDex's catalog names its files (tests/fixtures/file-names.txt).
// Each line records a name's episode as `episodeFromFilename` reads it and its series title as `episodeTitle` reads
// it. A change to how file names are read that alters a line fails here; after checking the change is meant,
// `UPDATE_LISTINGS=1 npm test -- file-names` rewrites the file, and its diff shows every name that reads differently.
// To add a name, append a line `?<tab><tab><name>` and rewrite the file.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { FILE_NAME_MEMO_LIMIT, episodeFromFilename, episodeTitle } from '../shared/releases.js'

const FILE = new URL('../../tests/fixtures/file-names.txt', import.meta.url)

/** An episode as one line records it: `S1:5`, `S1:14-15`, `-:5?` for an unlabelled number, `∅` for none. */
function reading(name: string): string {
  const episode = episodeFromFilename(name)
  if (!episode) return '∅'
  const season = episode.season === null ? '-' : `S${episode.season}`
  return `${season}:${episode.episode}${episode.last ? `-${episode.last}` : ''}${episode.explicit ? '' : '?'}`
}

test('every file name of the catalog sample reads as tests/fixtures/file-names.txt records', () => {
  const recorded = readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n')
  const names = recorded
    .split('\n')
    .filter(Boolean)
    .map(line => line.split('\t').slice(2).join('\t'))
  const read = `${names.map(name => [reading(name), episodeTitle(name) ?? '', name].join('\t')).join('\n')}\n`
  if (process.env.UPDATE_LISTINGS) writeFileSync(FILE, read)
  assert.equal(
    read,
    process.env.UPDATE_LISTINGS ? read : recorded,
    'A file name reads differently. If the change is meant, run UPDATE_LISTINGS=1 npm test -- file-names and read the diff.',
  )
})

test('a file name is read once while it is remembered, and the memory never outgrows its bound', () => {
  const name = '[Holomux] Memo Show 03 [BD 1080p][61C78D1D].mkv'
  const first = episodeFromFilename(name)
  assert.deepEqual(first, { season: null, episode: 3, explicit: false })
  assert.equal(episodeFromFilename(name), first, 'a name read again gives the reading it is remembered by')
  assert.equal(episodeTitle(name), 'Memo Show')
  assert.ok(Object.isFrozen(first), 'a remembered reading is shared, so no caller can change it')

  // Reading more distinct names than the bound forgets the one read longest ago, and keeps the latest.
  const latest = `Memo Show ${FILE_NAME_MEMO_LIMIT} - 01 [1080p].mkv`
  for (let index = 1; index <= FILE_NAME_MEMO_LIMIT; index++) episodeFromFilename(`Memo Show ${index} - 01 [1080p].mkv`)
  const remembered = episodeFromFilename(latest)
  assert.equal(episodeFromFilename(latest), remembered)
  const reread = episodeFromFilename(name)
  assert.notEqual(reread, first, 'the name read longest ago was forgotten, so it is read anew')
  assert.deepEqual(reread, first, 'and reads the same')
})
