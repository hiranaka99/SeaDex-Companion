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
