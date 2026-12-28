import assert from 'node:assert/strict'
import { test } from 'node:test'
import { offeredSuggestions, parseList } from '../frontend/src/list-field.js'

test('suggestions keep the first spelling of each name, ignoring case, in their given order', () => {
  assert.deepEqual(offeredSuggestions(['anime', 'Movies', 'ANIME', 'kids', 'movies', 'Anime', 'kids']), [
    'anime',
    'Movies',
    'kids',
  ])
})

test('a list keeps a known name that holds a comma whole and splits everything else', () => {
  const known = ['/data/Anime, Current', '/data/Anime', '/data/movies']
  assert.deepEqual(parseList('/data/anime, current, /data/movies', known), ['/data/anime, current', '/data/movies'])
  assert.deepEqual(parseList('/data/tv,/data/Anime, Current ,', known), ['/data/tv', '/data/Anime, Current'])
  assert.deepEqual(parseList('/data/Anime, Currently\n/data/Anime', known), ['/data/Anime', 'Currently'])
  assert.deepEqual(parseList('/data/Anime, Current'), ['/data/Anime', 'Current'])
  assert.deepEqual(parseList(' , ,\n', known), [])
})
