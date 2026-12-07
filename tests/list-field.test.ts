import assert from 'node:assert/strict'
import { test } from 'node:test'
import { offeredSuggestions } from '../frontend/src/list-field.js'

test('suggestions keep the first spelling of each name, ignoring case, in their given order', () => {
  assert.deepEqual(offeredSuggestions(['anime', 'Movies', 'ANIME', 'kids', 'movies', 'Anime', 'kids']), [
    'anime',
    'Movies',
    'kids',
  ])
})

test('suggestions without repeats are offered unchanged', () => {
  assert.deepEqual(offeredSuggestions(['/data/anime', '/data/Anime 4K', 'nyaa']), [
    '/data/anime',
    '/data/Anime 4K',
    'nyaa',
  ])
  assert.deepEqual(offeredSuggestions([]), [])
})

test('ten thousand suggestions are de-duplicated in one pass', () => {
  const names = Array.from({ length: 10_000 }, (_, index) => `Tag ${index % 2_500}`)
  const started = performance.now()
  const offered = offeredSuggestions(names)
  assert.equal(offered.length, 2_500)
  assert.equal(offered[2_499], 'Tag 2499')
  assert.ok(performance.now() - started < 50, 'Linear de-duplication finishes well within a frame budget')
})
