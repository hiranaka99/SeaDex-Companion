import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { recentLog } from '../server/logging.js'
import { setExclusion } from '../server/user-rules.js'
import { isolateScans, scannedLibrary, seasonCandidate } from './support/scanned-library.js'

const EPISODES = Array.from({ length: 12 }, (_, index) => index + 1)
const remux = seasonCandidate('Remux', 6, 'a')
const encode = seasonCandidate('Encode', 1.5, 'b')

describe('an upgrade that was announced', () => {
  isolateScans({ beforeEach, afterEach })

  test('is announced again when SeaDex picks its group anew after another group was the upgrade', async () => {
    const show = scannedLibrary([
      { title: 'Show', releases: [remux] },
      { title: 'Other', releases: [remux] },
    ])
    const announced = async () => {
      await show.scan()
      return show.announced().map(result => [result.title, result.best_group])
    }
    assert.deepEqual(await announced(), [
      ['Show', 'Remux'],
      ['Other', 'Remux'],
    ])
    show.list('Show', [encode])
    assert.deepEqual(await announced(), [['Show', 'Encode']])
    show.hold('Show', { Encode: EPISODES })
    assert.deepEqual(await announced(), [], 'The best release is owned')
    show.list('Show', [{ ...remux, info_hashes: ['c'.repeat(40)] }])
    assert.deepEqual(await announced(), [['Show', 'Remux']], 'A new upgrade over the best release owned')
    assert.deepEqual(await announced(), [])
  })

  test('is not announced again when a scan finds no AniList match for its title in between', async () => {
    const show = scannedLibrary([{ title: 'Show', releases: [remux] }])
    await show.scan()
    show.unmatch('Show')
    await show.scan()
    show.match('Show')
    await show.scan()
    assert.equal(show.season('Show').best_group, 'Remux')
    assert.deepEqual(show.announced(), [])
  })
})

describe('the log line of a finished scan', () => {
  isolateScans({ beforeEach, afterEach })

  test('counts a season whose upgrade is ignored as ignored', async () => {
    const show = scannedLibrary([
      { title: 'Show', releases: [remux] },
      { title: 'Other', releases: [remux] },
    ])
    await show.scan()
    await setExclusion(show.season('Show').library_key!, 1, '', true)
    await show.scan()
    const finished = recentLog().lines.filter(line => line.includes('Scan finished in'))
    assert.match(finished.at(-1)!, /2 results \(1 upgrade, 1 ignored\)/)
  })
})
