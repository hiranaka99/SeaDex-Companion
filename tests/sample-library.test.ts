import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seasonParts } from '../shared/season-parts.js'
import { sampleLibrary } from './support/sample-library.js'

for (const season of sampleLibrary) {
  test(`${season.title} S${season.season} has notes and complete episode lists for both release options`, () => {
    let first = 1
    let ownedBytes = 0
    for (const part of seasonParts(season)) {
      assert.ok(part.notes?.trim() && part.notes.trim() !== '-')
      assert.ok(part.url)
      assert.equal(part.releases.length, 2)
      assert.equal(part.releases.filter(({ release }) => release.ownership === 'verified').length, 1)
      assert.equal(part.releases.filter(({ release }) => release.target).length, 1)
      let count = 0
      for (const { release } of part.releases) {
        const files = release.torrent_files?.[0]?.files
        assert.ok(files?.length)
        count ||= files.length
        assert.equal(files.length, count)
        assert.equal(
          files.reduce((sum, file) => sum + file.length, 0),
          release.size,
        )
        if (release.ownership === 'verified') ownedBytes += release.size
        for (const [index, file] of files.entries()) {
          assert.equal(Number(/E(\d+)/.exec(file.name)?.[1]), first + index)
          assert.ok(file.length > 0)
        }
      }
      first += count
    }
    assert.ok(first > 1)
    assert.equal(ownedBytes, season.local_size)
  })
}
