// Every saved SeaDex fixture, replayed in each of its cases (tests/fixtures/seadex/cases.json), lists exactly what its
// <fixture>.listing.txt records. A change to the catalog, season layout, title assessment or season scope that alters
// a listing fails here; after checking the change is meant, \`UPDATE_LISTINGS=1 npm test -- seadex-listings\` rewrites
// the files, and their diff shows every listing the change moved.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { fixtureListing, SEADEX_FIXTURES, seadexCases } from './support/seadex-replay.js'

for (const fixture of seadexCases()) {
  const name = fixture.fixture.replace(/\.json$/, '.listing.txt')
  test(`replaying ${fixture.fixture} lists what ${name} records`, async () => {
    const file = new URL(name, SEADEX_FIXTURES)
    const listing = await fixtureListing(fixture)
    if (process.env.UPDATE_LISTINGS) writeFileSync(file, listing)
    const recorded = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : ''
    assert.equal(
      listing,
      recorded,
      `${name} differs from the replay. If the change is meant, run UPDATE_LISTINGS=1 npm test -- seadex-listings and read the diff.`,
    )
  })
}
